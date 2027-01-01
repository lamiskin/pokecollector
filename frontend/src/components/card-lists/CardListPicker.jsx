import WindowedCardGrid from '../WindowedCardGrid'
import { useEffect, useId, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Eye, EyeOff, RotateCcw } from 'lucide-react'
import { searchCards } from '../../api/client'
import { useDebouncedValue } from '../../hooks/useDebouncedValue'
import { resolveCardImageUrl } from '../../utils/imageUrl'
import { cardNumberMatches } from '../../utils/cardNumbers'
import { normalizeSearchText, textIncludes } from '../../utils/textSearch'
import { printingDetailNames } from '../../utils/printingDetails'
import { getDefaultVariant } from '../../utils/cardVariants'
import {
  binderPickerItemsWithQuantities,
  binderPickerQuantitiesAreValid,
  binderPickerQuantityMaximum,
  clampBinderPickerQuantity,
} from '../../utils/binderQuantity'
import {
  PICKER_SELECTION_LIMIT,
  aggregateCollectionItems,
  cardListPickerOptions,
  dropUnavailablePickerItems,
  filterCollectionCards,
  orderPickerEntries,
  pickerCandidates,
  pickerSelectionSummary,
  selectAllPickerItems,
  pickerEntryId,
} from '../../utils/cardListPicker'
import { useRangeSelection } from '../../hooks/useRangeSelection'
import { preventShiftTextSelection } from '../../utils/rangeSelection'
import { CardDisplay, withCollectionItemState } from '../card-system'
import CardSelectionQuantityModal from '../card-system/CardSelectionQuantityModal'
import { CollectionCardDisplay } from '../CollectionCardImage'

const PAGE_SIZE = 24
const CONDITIONS = ['Mint', 'NM', 'LP', 'MP', 'HP']
const PICKER_WIDE_MEDIA_QUERY = '(min-width: 640px)'

function initialPickerWide() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia(PICKER_WIDE_MEDIA_QUERY).matches
}

function usePickerWide() {
  const [wide, setWide] = useState(initialPickerWide)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mediaQuery = window.matchMedia(PICKER_WIDE_MEDIA_QUERY)
    const update = event => setWide(event.matches)
    setWide(mediaQuery.matches)
    mediaQuery.addEventListener('change', update)
    return () => mediaQuery.removeEventListener('change', update)
  }, [])
  return wide
}

function filterExactCollectionItems(items, filters) {
  const query = normalizeSearchText(filters.search)
  return items.filter(item => {
    const card = item.card
    if (!card) return false
    if (filters.type && normalizeSearchText(card.supertype) !== normalizeSearchText(filters.type)) return false
    if (filters.set && (card.set_ref?.id || card.set_id) !== filters.set) return false
    if (filters.language && (card.lang || item.lang || '') !== filters.language) return false
    if (filters.variant && (item.variant || '') !== filters.variant) return false
    if (filters.condition && item.condition !== filters.condition) return false
    if (!query) return true

    const shortcode = /^([A-Za-z0-9]+)\s+(\d+)$/.exec(query)
    const shortcodeMatches = shortcode && [card.set_ref?.abbreviation, card.set_id, card.set_ref?.tcg_set_id]
      .some(value => normalizeSearchText(value) === shortcode[1])
      && cardNumberMatches(card.number, String(parseInt(shortcode[2], 10)))

    return textIncludes(card.name, query)
      || textIncludes(card.set_ref?.name || card.set_name, query)
      || printingDetailNames(item.printing_details).some(name => textIncludes(name, query))
      || cardNumberMatches(card.number, query)
      || shortcodeMatches
  })
}

function pickerItem(item, selectionMode, maxQuantityById) {
  const card = item.card || item
  const id = selectionMode === 'collection-item' ? item.id : card.id
  const maxQuantity = selectionMode === 'collection-item'
    ? maxQuantityById?.[item.id] ?? item.maxQuantity ?? 0
    : item.maxQuantity

  return {
    id,
    card,
    sourceItem: item,
    name: card.name,
    subtitle: selectionMode === 'collection-item'
      ? [
          card.set_ref?.name || card.set_name,
          card.number,
          item.variant || 'Normal',
          item.condition,
          ...printingDetailNames(item.printing_details),
        ].filter(Boolean).join(' · ')
      : [card.set_ref?.name || card.set_name, card.number].filter(Boolean).join(' · '),
    image: resolveCardImageUrl(card),
    ...(maxQuantity === undefined ? {} : { maxQuantity }),
  }
}

export default function CardListPicker({
  open,
  title,
  collection = [],
  existingCardIds = [],
  unavailableCollectionItemIds = [],
  maxQuantityById = {},
  selectionMode = 'card',
  allowCatalog = false,
  chooseFinish = false,
  limitOwnedQuantity = false,
  maximumQuantityField,
  unavailableReason,
  showSelectAll = true,
  feedback = null,
  onDroppedUnavailable,
  onSubmit,
  isSubmitting = false,
  sectionId,
  t,
  label,
}) {
  const generatedId = useId()
  const contentId = sectionId || `card-list-picker-${generatedId.replace(/:/g, '')}`
  const isWide = usePickerWide()
  const [source, setSource] = useState('owned')
  const [search, setSearch] = useState('')
  const [type, setType] = useState('')
  const [set, setSet] = useState('')
  const [language, setLanguage] = useState('')
  const [variant, setVariant] = useState('')
  const [condition, setCondition] = useState('')
  const [selectedItems, setSelectedItems] = useState({})
  const [quantityItems, setQuantityItems] = useState([])
  const [quantities, setQuantities] = useState({})
  const [plannedVariants, setPlannedVariants] = useState({})
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [showUnavailable, setShowUnavailable] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [selectionNotice, setSelectionNotice] = useState('')

  const exactCopyMode = selectionMode === 'collection-item'
  const aggregatedCollection = useMemo(
    () => aggregateCollectionItems(collection, maximumQuantityField),
    [collection, maximumQuantityField],
  )
  const ownedItems = exactCopyMode ? collection : aggregatedCollection
  const options = useMemo(() => cardListPickerOptions(ownedItems), [ownedItems])
  const variants = useMemo(() => [...new Set(collection.map(item => item.variant).filter(Boolean))].sort(), [collection])
  const existingIds = useMemo(() => new Set([...existingCardIds].map(String)), [existingCardIds])
  const unavailableIds = useMemo(() => new Set([...unavailableCollectionItemIds].map(String)), [unavailableCollectionItemIds])
  const selectedIds = useMemo(() => new Set(Object.keys(selectedItems)), [selectedItems])
  const debouncedSearch = useDebouncedValue(search.trim(), 300)

  const { data: catalogData, isFetching: catalogLoading } = useQuery({
    queryKey: ['card-list-picker-catalog', debouncedSearch, visibleCount],
    queryFn: () => searchCards({ name: debouncedSearch, lang: 'all', page: 1, page_size: visibleCount }).then(response => response.data),
    enabled: open && allowCatalog && source === 'catalog' && debouncedSearch.length >= 2,
  })

  const filteredOwnedItems = useMemo(() => {
    const filters = { search, type, set, language, variant, condition }
    return exactCopyMode
      ? filterExactCollectionItems(ownedItems, filters)
      : filterCollectionCards(ownedItems, filters)
  }, [condition, exactCopyMode, language, ownedItems, search, set, type, variant])

  const ownedEntries = useMemo(() => filteredOwnedItems.map(item => {
    const normalized = pickerItem(item, selectionMode, maxQuantityById)
    const alreadyAdded = !exactCopyMode && existingIds.has(String(normalized.card.id))
    const unavailable = unavailableIds.has(String(normalized.id)) || binderPickerQuantityMaximum(normalized) < 1
    // Hidden until asked for: "Show unavailable" lists the copies filed elsewhere.
    return { item, normalized, alreadyAdded, unavailable, blocked: alreadyAdded || unavailable }
  }), [exactCopyMode, existingIds, filteredOwnedItems, maxQuantityById, selectionMode, unavailableIds])
  const allOwnedEntries = useMemo(() => ownedItems.map(item => {
    const normalized = pickerItem(item, selectionMode, maxQuantityById)
    const alreadyAdded = !exactCopyMode && existingIds.has(String(normalized.card.id))
    const unavailable = unavailableIds.has(String(normalized.id)) || binderPickerQuantityMaximum(normalized) < 1
    return { item, normalized, alreadyAdded, unavailable, blocked: alreadyAdded || unavailable }
  }), [exactCopyMode, existingIds, maxQuantityById, ownedItems, selectionMode, unavailableIds])
  const blockedOwnedCount = ownedEntries.filter(entry => entry.blocked).length

  useEffect(() => {
    setVisibleCount(PAGE_SIZE)
  }, [source, search, type, set, language, variant, condition, showUnavailable])

  const displayedOwnedEntries = orderPickerEntries(ownedEntries, showUnavailable)
  const catalogCards = useMemo(() => catalogData?.data || [], [catalogData])
  const catalogEntries = useMemo(
    () => catalogCards.map(card => ({ card, blocked: existingIds.has(String(card.id)) })),
    [catalogCards, existingIds],
  )
  const blockedCatalogCount = catalogEntries.filter(entry => entry.blocked).length
  const displayedCatalogEntries = orderPickerEntries(catalogEntries, showUnavailable)
  const displayedEntries = source === 'catalog' ? displayedCatalogEntries : displayedOwnedEntries
  const selectionSummary = pickerSelectionSummary(selectedItems, displayedEntries)
  const selectableCandidates = useMemo(() => pickerCandidates(
    source === 'catalog' ? catalogEntries : ownedEntries,
    entry => (
      source === 'catalog'
        ? { ...pickerItem(entry.card, selectionMode, maxQuantityById), origin: 'catalog' }
        : { ...entry.normalized, origin: 'owned' }
    ),
  ), [catalogEntries, ownedEntries, maxQuantityById, selectionMode, source])
  const rangeSelection = useRangeSelection({
    items: displayedEntries,
    getId: pickerEntryId,
    canSelect: entry => !entry.blocked,
    resetKey: JSON.stringify([source, search, type, set, language, variant, condition, showUnavailable, open]),
  })
  const totalCatalogCards = Number(catalogData?.total_count) || catalogCards.length
  const hasMore = source === 'catalog'
    ? catalogCards.length < totalCatalogCards
    : false
  const hasFilters = Boolean(search || type || set || language || variant || condition)

  useEffect(() => {
    setSelectionNotice('')
  }, [source, search, type, set, language, variant, condition])

  const clearSelection = () => {
    rangeSelection.clear()
    setSelectedItems({})
    setSelectionNotice('')
  }
  const resetFilters = () => {
    setSearch('')
    setType('')
    setSet('')
    setLanguage('')
    setVariant('')
    setCondition('')
    setShowUnavailable(false)
    setSelectionNotice('')
  }
  const switchSource = nextSource => {
    setSource(nextSource)
    resetFilters()
  }
  const toggleSelection = (entry, event) => {
    const origin = source === 'catalog' ? 'catalog' : 'owned'
    const normalize = target => pickerItem(origin === 'catalog' ? target.card : target.item, selectionMode, maxQuantityById)
    const id = pickerEntryId(entry)
    const isSelected = selectedIds.has(id)
    // A picked copy that is no longer free can still be unpicked.
    if (entry.blocked && !isSelected) return
    const picked = entry.blocked
      ? { targets: [entry], selected: false }
      : rangeSelection.pick(entry, event, isSelected)
    if (!picked.targets.length) return
    const next = { ...selectedItems }
    for (const target of picked.targets) {
      const normalized = normalize(target)
      const targetId = String(normalized.id)
      if (picked.selected) next[targetId] = next[targetId] || { ...normalized, origin }
      else delete next[targetId]
    }
    const size = Object.keys(next).length
    if (picked.selected && size > PICKER_SELECTION_LIMIT && size > selectedIds.size) {
      setSelectionNotice(t('bulkRemoval.limit'))
      return
    }
    setSelectionNotice('')
    setSelectedItems(next)
  }
  const handleSelectAll = () => {
    const result = selectAllPickerItems(selectedItems, selectableCandidates, PICKER_SELECTION_LIMIT)
    if (result.limitExceeded) {
      setSelectionNotice(t('bulkRemoval.limit'))
      return
    }
    setSelectionNotice('')
    setSelectedItems(result.selectedItems)
  }
  const prepareQuantities = () => {
    const items = Object.values(selectedItems).map(item => {
      if (limitOwnedQuantity && item.maxQuantity === undefined) {
        return { ...item, maxQuantity: item.sourceItem.quantity }
      }
      return item
    }).filter(item => binderPickerQuantityMaximum(item) > 0)
    if (!items.length) return
    setQuantities(Object.fromEntries(items.map(item => [item.id, clampBinderPickerQuantity(quantities[item.id] ?? '1', item)])))
    // With one free copy of each there is no quantity to choose.
    if (!chooseFinish && items.every(item => binderPickerQuantityMaximum(item) === 1)) submitItems(items.map(item => ({ ...item, quantity: 1 })))
    else setQuantityItems(items)
  }
  const submitQuantities = () => {
    const items = binderPickerItemsWithQuantities(quantityItems, quantities).map(item => (
      chooseFinish ? { ...item, variant: plannedVariants[item.id] || getDefaultVariant(item.card) } : item
    ))
    if (binderPickerQuantitiesAreValid(items)) return submitItems(items)
  }
  const submitItems = async items => {
    setSubmitting(true)
    try {
      const result = await onSubmit(items)
      const succeeded = new Set((result?.succeededIds || items.map(item => item.id)).map(String))
      setSelectedItems(current => Object.fromEntries(Object.entries(current).filter(([id]) => !succeeded.has(id))))
      setQuantityItems([])
      setSelectionNotice('')
      setQuantities(current => Object.fromEntries(Object.entries(current).filter(([id]) => !succeeded.has(id))))
    } catch {
      // Keep the selection so the caller's error state can be retried.
      setQuantityItems([])
    } finally {
      setSubmitting(false)
    }
  }

  useEffect(() => {
    if (!open) return
    const result = dropUnavailablePickerItems(selectedItems, (id, item) => {
      if (item?.origin === 'catalog') {
        const entry = catalogEntries.find(candidate => String(candidate.card.id) === id)
        return entry ? !entry.blocked : true
      }
      const entry = allOwnedEntries.find(candidate => String(candidate.normalized.id) === id)
      return entry ? !entry.blocked : false
    })
    if (!result.dropped.length) return
    setSelectedItems(result.selectedItems)
    onDroppedUnavailable?.(result.dropped)
  }, [open, selectedItems, allOwnedEntries, catalogEntries, onDroppedUnavailable])

  if (!open) return null

  const renderOwnedCard = (entry, index) => {
    const { item, normalized, alreadyAdded, unavailable } = entry
    const id = String(normalized.id)
    const card = normalized.card
    const selected = selectedIds.has(id)
    const unavailableMessage = alreadyAdded
      ? t('binderTypes.alreadyUsed')
      : unavailable
        ? unavailableReason || t('binderTypes.alreadyUsed')
        : ''
    const cardState = withCollectionItemState(card, item)

    return (
      <CollectionCardDisplay
        key={exactCopyMode ? `${card.id}-${item.id}` : card.id}
        item={item}
        card={exactCopyMode ? card : cardState}
        image={resolveCardImageUrl(card)}
        compact={exactCopyMode}
        selected={selected}
        loading={index < PAGE_SIZE ? 'eager' : 'lazy'}
        variantEffectSource={exactCopyMode ? item.variant : item}
        stateIndicatorProps={{ card: cardState, alwaysShowQuantity: true, showWishlist: false }}
        unavailableReason={unavailableMessage}
        actionLabel={label?.('cardListPicker.selectCardAction', { name: card.name })}
        onClick={event => toggleSelection(entry, event)}
        overlay={exactCopyMode ? (
          <div className="absolute bottom-1 left-1 right-1 z-20 line-clamp-2 rounded-lg bg-black/80 px-1.5 py-1 text-center text-[9px] leading-tight text-white sm:bottom-2 sm:left-2 sm:right-2">
            {[item.variant || 'Normal', item.condition, ...printingDetailNames(item.printing_details)].filter(Boolean).join(' · ')}
          </div>
        ) : undefined}
      />
    )
  }

  const selectionSummaryText = selectionSummary.notShown > 0
    ? label('cardListPicker.selectedWithHidden', { selected: selectionSummary.count, notShown: selectionSummary.notShown })
    : label('cardListPicker.selectedCount', { count: selectionSummary.count })
  const selectAllLabel = label('cardListPicker.selectAllShown', { count: selectableCandidates.length })

  return (
    <>
      <section className={`card border-brand-red/20 space-y-3 pb-4`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-text-primary">{title}</h2>
          <div className="flex flex-wrap items-center gap-2">
            {hasFilters && <button type="button" className="btn-ghost-sm px-2 text-xs" onClick={resetFilters}><RotateCcw size={13} /> {t('cardListPicker.clearFilters')}</button>}
            {isWide && <div className="flex items-center gap-2">
              <span className="text-sm text-text-secondary" aria-live="polite">{selectionSummaryText}</span>
              <button type="button" className="btn-ghost-sm" disabled={selectionSummary.count === 0 || isSubmitting || submitting} onClick={clearSelection}>{t('common.clear')}</button>
              {showSelectAll && <button type="button" className="btn-ghost-sm" disabled={selectableCandidates.length === 0 || isSubmitting || submitting} onClick={handleSelectAll}>{selectAllLabel}</button>}
              <button type="button" className="btn-primary-sm" disabled={selectionSummary.count === 0 || isSubmitting || submitting} onClick={prepareQuantities}>{t('common.add')} ({selectionSummary.count})</button>
            </div>}
          </div>
        </div>

        {selectionNotice && <p role="alert" className="text-sm text-brand-red">{selectionNotice}</p>}
        {feedback?.text && (
          <p role={feedback.tone === 'success' ? 'status' : 'alert'} className={`rounded-lg px-3 py-2 text-sm ${feedback.tone === 'success' ? 'bg-green/10 text-green' : 'bg-brand-red/10 text-brand-red'}`}>
            {feedback.text}
          </p>
        )}

        <div id={contentId} className="space-y-3">
          {allowCatalog && <div className="grid grid-cols-2 gap-2" role="tablist">
            <button type="button" role="tab" aria-selected={source === 'owned'} className={source === 'owned' ? 'btn-primary justify-center' : 'btn-secondary justify-center'} onClick={() => switchSource('owned')}>{t('cardListPicker.ownedCards')}</button>
            <button type="button" role="tab" aria-selected={source === 'catalog'} className={source === 'catalog' ? 'btn-primary justify-center' : 'btn-secondary justify-center'} onClick={() => switchSource('catalog')}>{t('cardListPicker.allCards')}</button>
          </div>}

          <input className="input" value={search} onChange={event => setSearch(event.target.value)} placeholder={source === 'catalog' ? t('cardListPicker.searchAllCards') : t('cardListPicker.searchOwned')} autoFocus />

          {source === 'owned' && <div className={`grid grid-cols-2 gap-2 ${exactCopyMode ? 'sm:grid-cols-3 lg:grid-cols-5' : 'sm:grid-cols-3'}`}>
            <select className="select min-w-0 py-1.5 text-xs" value={type} onChange={event => setType(event.target.value)} aria-label={t('cardListPicker.filterType')}><option value="">{t('cardListPicker.allTypes')}</option><option value="Pokemon">{t('decks.Pokemon')}</option><option value="Trainer">{t('decks.Trainer')}</option><option value="Energy">{t('decks.Energy')}</option></select>
            <select className="select min-w-0 py-1.5 text-xs" value={set} onChange={event => setSet(event.target.value)} aria-label={t('cardListPicker.filterSet')}><option value="">{t('cardListPicker.allSets')}</option>{options.sets.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}</select>
            <select className="select min-w-0 py-1.5 text-xs" value={language} onChange={event => setLanguage(event.target.value)} aria-label={t('cardListPicker.filterLanguage')}><option value="">{t('cardListPicker.allLanguages')}</option>{options.languages.map(option => <option key={option} value={option}>{option}</option>)}</select>
            {exactCopyMode && <select className="select min-w-0 py-1.5 text-xs" value={variant} onChange={event => setVariant(event.target.value)} aria-label={t('variants.allVariants')}><option value="">{t('variants.allVariants')}</option>{variants.map(option => <option key={option} value={option}>{option}</option>)}</select>}
            {exactCopyMode && <select className="select min-w-0 py-1.5 text-xs" value={condition} onChange={event => setCondition(event.target.value)} aria-label={t('common.allConditions')}><option value="">{t('common.allConditions')}</option>{CONDITIONS.map(option => <option key={option} value={option}>{option}</option>)}</select>}
          </div>}

          {(source === 'catalog' ? blockedCatalogCount : blockedOwnedCount) > 0 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={`btn-ghost py-1.5 px-2 text-xs font-medium ${showUnavailable ? 'text-brand-red border-brand-red/30 bg-brand-red/10' : ''}`}
                aria-pressed={showUnavailable}
                onClick={() => setShowUnavailable(current => !current)}
              >
                {showUnavailable ? <EyeOff size={14} /> : <Eye size={14} />}
                {showUnavailable ? t('cardListPicker.hideUnavailable') : t('cardListPicker.showUnavailable')}
                <span className="rounded-full bg-bg-elevated px-1.5 py-0.5 text-[10px] text-text-secondary">{source === 'catalog' ? blockedCatalogCount : blockedOwnedCount}</span>
              </button>
            </div>
          )}

          <div className="max-h-[38rem] overflow-y-auto pr-1 pb-36 sm:pb-0" onMouseDown={preventShiftTextSelection}>
            <WindowedCardGrid measureRows={exactCopyMode} className="grid grid-cols-3 items-start gap-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8" data-testid="card-list-picker-grid" items={source === 'owned' ? displayedOwnedEntries : displayedCatalogEntries} getKey={entry => entry.normalized ? String(entry.normalized.id) : String(entry.card?.id ?? entry.id)} renderItem={(entry, index) => {
                if (source === 'owned') return renderOwnedCard(entry, index)
                const { card, blocked } = entry
                const selected = selectedIds.has(String(card.id))
                return <CardDisplay key={card.id} card={card} image={resolveCardImageUrl(card)} selected={selected} unavailableReason={blocked ? t('binderTypes.alreadyUsed') : ''} actionLabel={label?.('cardListPicker.selectCardAction', { name: card.name })} onClick={event => toggleSelection(entry, event)} />
              }} />
              {catalogLoading && <p className="col-span-full py-8 text-center text-xs text-text-muted">{t('common.loading')}</p>}
              {!catalogLoading && source === 'catalog' && debouncedSearch.length < 2 && <p className="col-span-full py-8 text-center text-xs text-text-muted">{t('cardListPicker.searchAllHint')}</p>}
              {!catalogLoading && source === 'catalog' && debouncedSearch.length >= 2 && catalogCards.length === 0 && <p className="col-span-full py-8 text-center text-xs text-text-muted">{t('cardListPicker.noCatalogCards')}</p>}
              {!catalogLoading && source === 'catalog' && debouncedSearch.length >= 2 && catalogEntries.length > 0 && displayedCatalogEntries.length === 0 && <p className="col-span-full py-8 text-center text-xs text-text-muted">{t('cardListPicker.allUnavailable')}</p>}
              {source === 'owned' && filteredOwnedItems.length === 0 && <p className="col-span-full py-8 text-center text-xs text-text-muted">{t('cardListPicker.noOwnedCards')}</p>}
              {source === 'owned' && filteredOwnedItems.length > 0 && displayedOwnedEntries.length === 0 && <p className="col-span-full py-8 text-center text-xs text-text-muted">{t('cardListPicker.allUnavailable')}</p>}
            {hasMore && <div className="flex justify-center py-4"><button type="button" className="btn-secondary" onClick={() => setVisibleCount(current => current + PAGE_SIZE)}>{t('common.more')}</button></div>}
          </div>

          {/* Portalled: the card's backdrop-filter would anchor a fixed bar to the
              card, and the app shell's overflow makes sticky inert. */}
          {!isWide && createPortal(<div data-testid="card-list-picker-bar" className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom))] left-3 right-3 z-40 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-bg-surface/95 p-3 shadow-xl backdrop-blur">
            <span className="min-w-0 flex-1 text-xs font-semibold text-text-primary" aria-live="polite">{selectionSummaryText}</span>
            <button type="button" className="btn-ghost-sm" disabled={selectionSummary.count === 0 || isSubmitting || submitting} onClick={clearSelection}>{t('common.clear')}</button>
            {showSelectAll && <button type="button" className="btn-ghost-sm" disabled={selectableCandidates.length === 0 || isSubmitting || submitting} onClick={handleSelectAll}>{selectAllLabel}</button>}
            <button type="button" className="btn-primary-sm justify-center" disabled={selectionSummary.count === 0 || isSubmitting || submitting} onClick={prepareQuantities}>{t('common.add')} ({selectionSummary.count})</button>
          </div>, document.body)}
        </div>
      </section>

      <CardSelectionQuantityModal
        t={t}
        items={quantityItems}
        quantities={quantities}
        chooseFinish={chooseFinish}
        variants={plannedVariants}
        onVariantChange={(id, value) => setPlannedVariants(current => ({ ...current, [id]: value }))}
        onQuantityChange={(id, value) => setQuantities(current => ({ ...current, [id]: value }))}
        onClose={() => setQuantityItems([])}
        onSubmit={submitQuantities}
        isSubmitting={isSubmitting || submitting}
      />
    </>
  )
}
