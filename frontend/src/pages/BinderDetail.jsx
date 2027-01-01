import { apiErrorDetail } from '../utils/apiErrorText'
import { bulkRemoveBinderEntries } from '../api/client'
import ConfirmDetails from '../components/ui/ConfirmDetails'
import BinderIcon from '../components/card-lists/BinderIcon'
import { isCancelled, usePlacedRelease } from '../hooks/usePlacedRelease'
import { useBulkRemoval } from '../hooks/useBulkRemoval'
import BulkRemovalToolbar, { BulkRemovalToggle, BulkRemovalActions } from '../components/BulkRemovalToolbar'
import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Plus, Minus, Trash2, Package, Star, Download, Upload, X, Heart, HelpCircle, Pencil, MoreHorizontal, CheckSquare, Move } from 'lucide-react'
import { getBinderCards, getBinderLayout, removeCardFromBinder, removeBinderEntry, getCollection, updateBinderEntry, getBinderEntryEquivalentPrints, getBinderPrintOptimization, applyBinderPrintOptimization, switchBinderEntryCard, addBinderEntryToWishlist, addBinderCardsToWishlist, convertWishlistBinderToCollection, convertCollectionBinderToWishlist, importBinderCsv, exportBinderCsv, getApiErrorMessage } from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { hasCatalogueImage, resolveCardImageUrl } from '../utils/imageUrl'
import { normalizeSearchText, textIncludes } from '../utils/textSearch'
import { tcgdexLanguageLabel } from '../utils/tcgdexLanguages'
import { invalidateCardState, invalidateTcgdexFilterLanguages } from '../utils/queryInvalidation'
import { BINDER_SORT_OPTIONS, sortBinderCards } from '../utils/binderCards'
import { addBinderSelection } from '../utils/binderBulkAdd'
import { formatBinderCountSummary } from '../utils/binderCounts'
import { binderPickerItemsWithQuantities, binderPickerQuantitiesAreValid, canConvertWishlistBinder } from '../utils/binderQuantity'
import { CardDialog, CardLegend } from '../components/card-system'
import { CollectionCardDisplay, OwnPhotoOverlayBadge, showsOwnPhoto, useCollectionPhotoUrl } from '../components/CollectionCardImage'
import Modal from '../components/ui/Modal'
import BinderCsvImportModal, { downloadBinderCsvTemplate } from '../components/binders/BinderCsvImportModal'
import CardSelectionQuantityModal from '../components/card-system/CardSelectionQuantityModal'
import CardListPicker from '../components/card-lists/CardListPicker'
import CardListGallery from '../components/card-lists/CardListGallery'
import { groupPlannedEntries } from '../components/card-lists/groupPlannedEntries'
import { FinishBadge } from '../components/CardStateIndicators'
import { useDynamicFilterUrlState } from '../hooks/useDynamicFilterUrlState'
import PrintingDetailBadges from '../components/PrintingDetailBadges'
import { binderMessage } from '../utils/binderLayout'
import BinderLayoutPanel from '../components/binders/BinderLayoutPanel'
import CardLocations from '../components/binders/CardLocations'
import { CollectionEditModal } from './Collection'

const BINDER_FILTER_DEFINITIONS = {
  binderFilterSet: { param: 'binder_set', default: '' },
  binderFilterStatus: { param: 'binder_status', default: '' },
}

function BinderConversionModal({ t, target, onClose, onConfirm, isSubmitting }) {
  const isCollectionTarget = target === 'collection'
  return (
    <Modal
      isOpen={Boolean(target)}
      onClose={isSubmitting ? undefined : onClose}
      title={isCollectionTarget ? t('binderTypes.convertWishlist') : t('binderTypes.convertCollection')}
      size="md"
      mobileSheet={false}
    >
      <div className="space-y-4 p-5">
        <ConfirmDetails message={isCollectionTarget ? t('binderTypes.convertWishlistConfirm') : t('binderTypes.convertCollectionConfirm')} />
        <div className="flex flex-col gap-2 border-t border-border pt-4 sm:flex-row sm:justify-end">
          <button type="button" className="btn-ghost w-full sm:w-auto" disabled={isSubmitting} onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" className="btn-primary w-full whitespace-normal px-5 sm:w-auto" disabled={isSubmitting} onClick={onConfirm}>
            {isCollectionTarget ? <Package size={16} className="flex-shrink-0" /> : <Star size={16} className="flex-shrink-0" />}
            {isCollectionTarget ? t('binderTypes.convertWishlist') : t('binderTypes.convertCollection')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

export default function BinderDetail() {
  const { binderId } = useParams()
  const navigate = useNavigate()
  const { t, formatPrice, pricePrimaryField, settings } = useSettings()
  const label = (key, values) => Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, value), t(key))
  const queryClient = useQueryClient()
  // Actions that need cards out of their slots ask once, then finish.
  const withRelease = usePlacedRelease()
  const reportFailure = (error, fallback, options) => { if (!isCancelled(error)) toast.error(getApiErrorMessage(error, fallback), options) }
  const [showSearch, setShowSearch] = useState(false)
  const [pickerOutcome, setPickerOutcome] = useState(null)
  const [binderView, setBinderView] = useState('cards')
  const [binderFilterQuery, setBinderFilterQuery] = useState('')
  const [binderSortBy, setBinderSortBy] = useState('recent')
  const {
    filters: binderFilters,
    updateFilter: updateBinderFilter,
    clearFilters: clearBinderFilters,
  } = useDynamicFilterUrlState(BINDER_FILTER_DEFINITIONS)
  const { binderFilterSet, binderFilterStatus } = binderFilters
  const [badgeLegendOpen, setBadgeLegendOpen] = useState(false)
  const [selectedCard, setSelectedCard] = useState(null)
  const [moveRequest, setMoveRequest] = useState(null)
  const [editingItemId, setEditingItemId] = useState(null)
  const [showActions, setShowActions] = useState(false)
  const actionsButtonRef = useRef(null)
  const [selectedImageSource, setSelectedImageSource] = useState('catalogue')
  const [selectedCardTab, setSelectedCardTab] = useState('binder')
  const selectedCardPhotoItem = selectedCard
    ? {
        id: selectedCard.collection_item_id,
        card_id: selectedCard.card_id || selectedCard.id,
        has_scan_photo: selectedCard.has_scan_photo,
        card: selectedCard,
      }
    : null
  const preferOwnPhotos = settings.prefer_own_card_photos === 'true'
  const selectedCardOwnPhoto = showsOwnPhoto(selectedCardPhotoItem, selectedCard, preferOwnPhotos)
  const selectedCardPhotoUrl = useCollectionPhotoUrl(selectedCardPhotoItem, { eager: true })
  const selectedCardHasReference = hasCatalogueImage(selectedCard) || Boolean(selectedCard?.custom_image_url || selectedCard?.custom_image_url_override)
  const selectedCardDefaultSource = selectedCardOwnPhoto ? 'own' : 'catalogue'
  const selectedCardImage = selectedImageSource === 'own' && selectedCardPhotoUrl
    ? selectedCardPhotoUrl
    : resolveCardImageUrl(selectedCard, 'large')

  useEffect(() => {
    setSelectedImageSource(selectedCardDefaultSource)
  }, [selectedCard?.binder_card_id, selectedCardDefaultSource])
  const [showCsvImportModal, setShowCsvImportModal] = useState(false)
  const [showPrintOptimizer, setShowPrintOptimizer] = useState(false)
  const [selectedPrintOptimizationIds, setSelectedPrintOptimizationIds] = useState([])
  const [quantityDialog, setQuantityDialog] = useState(null)
  const [pickerQuantities, setPickerQuantities] = useState({})
  const [conversionTarget, setConversionTarget] = useState(null)
  const fileInputRef = useRef(null)
  const selectedCardCloseRef = useRef(null)

  const { data, isLoading } = useQuery({
    queryKey: ['binder-cards', binderId, pricePrimaryField],
    queryFn: () => getBinderCards(parseInt(binderId), { price_field: pricePrimaryField }).then(r => r.data),
  })

  const binder = data?.binder
  const binderType = binder?.binder_type || 'collection'
  const isWishlist = binderType === 'wishlist'
  const isCollection = binderType === 'collection'
  const availableCollectionItemQuantities = data?.available_collection_item_quantities || {}

  const { data: collectionData } = useQuery({
    queryKey: ['collection'],
    queryFn: () => getCollection({}).then(r => r.data),
    enabled: Boolean(binder),
  })
  // Collection rows with a copy that is not in any binder or deck yet.
  const fillItems = useMemo(() => (collectionData || [])
    .map(item => ({ item, free: data?.available_collection_item_quantities?.[item.id] || 0 }))
    .filter(({ free }) => free > 0), [collectionData, data])

  const failureReason = (failure) => (
    typeof failure?.reason === 'string'
      ? failure.reason
      : apiErrorDetail(failure?.reason, '')
  )
  const pickerSelectionMutation = useMutation({
    mutationFn: async ({ items }) => {
      const result = await addBinderSelection({
        binderId: parseInt(binderId),
        items,
        isWishlist,
      })
      if (result.succeededIds.length === 0 && result.failed.length > 0
        && result.failed.every(failure => typeof failure.reason !== 'string')) {
        throw result.failed[0].reason
      }
      return result
    },
    onSuccess: ({ succeededIds, failed }) => {
      if (failed.length === 0) {
        setPickerOutcome({ kind: 'success', added: succeededIds.length, failedIds: [], failedCount: 0, reason: '', droppedCount: 0 })
      } else {
        setPickerOutcome({
          kind: 'partial',
          added: succeededIds.length,
          failedIds: failed.map(failure => String(failure.id)),
          failedCount: failed.length,
          reason: failureReason(failed[0]),
          droppedCount: 0,
        })
      }
    },
    onError: (error) => {
      setPickerOutcome({ kind: 'error', message: apiErrorDetail(error, t('card.addFailed')) })
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] }),
        queryClient.invalidateQueries({ queryKey: ['binders'] }),
      ])
      invalidateTcgdexFilterLanguages(queryClient)
    },
  })

  const handlePickerDropped = useCallback((dropped) => {
    setPickerOutcome(current => {
      if (!current || current.kind !== 'partial' || !current.failedIds?.length) return current
      const failed = new Set(current.failedIds)
      const droppedFailed = dropped.filter(entry => failed.has(String(entry.id))).length
      if (!droppedFailed) return current
      return { ...current, droppedCount: current.droppedCount + droppedFailed }
    })
  }, [])

  const pickerFeedback = useMemo(() => {
    if (!pickerOutcome) return null
    if (pickerOutcome.kind === 'success') {
      return {
        tone: 'success',
        text: label('addMode.success', { count: pickerOutcome.added, binder: binder?.name || '' }),
      }
    }
    if (pickerOutcome.kind === 'partial') {
      const base = label('addMode.partial', { added: pickerOutcome.added, failed: pickerOutcome.failedCount })
      const reason = pickerOutcome.reason ? `: ${pickerOutcome.reason}` : ''
      const dropped = pickerOutcome.droppedCount > 0
        ? ` ${label('addMode.droppedUnavailable', { count: pickerOutcome.droppedCount })}`
        : ''
      return { tone: 'error', text: `${base}${reason}.${dropped}` }
    }
    return { tone: 'error', text: pickerOutcome.message }
  }, [pickerOutcome, binder?.name, t, label])

  const removeMutation = useMutation({
    mutationFn: ({ cardId, binderCardId }) => withRelease(token => binderCardId
      ? removeBinderEntry(parseInt(binderId), binderCardId, token)
      : removeCardFromBinder(parseInt(binderId), cardId, token)),
    onSuccess: () => {
      toast.success(t('common.remove') + ' ✓')
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      queryClient.invalidateQueries({ queryKey: ['binders'] })
    },
    onError: e => reportFailure(e, t('binderLayout.failed'), { duration: 10000 }),
  })

  const updateEntryMutation = useMutation({
    mutationFn: ({ binderCardId, requiredQuantity }) => withRelease(token => updateBinderEntry(parseInt(binderId), binderCardId, { required_quantity: requiredQuantity }, token)),
    onSuccess: (_data, variables) => {
      setSelectedCard(prev => {
        if (!prev || prev.binder_card_id !== variables.binderCardId) return prev
        const priorQuantity = prev.required_quantity || 1
        return {
          ...prev,
          required_quantity: variables.requiredQuantity,
          owned_quantity: isCollection ? variables.requiredQuantity : prev.owned_quantity,
          quantity: isCollection ? variables.requiredQuantity : prev.quantity,
          available_quantity: isCollection
            ? Math.max((prev.available_quantity || 0) + priorQuantity - variables.requiredQuantity, 0)
            : prev.available_quantity,
          missing_quantity: isCollection ? 0 : Math.max(variables.requiredQuantity - (prev.owned_quantity || 0), 0),
        }
      })
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      queryClient.invalidateQueries({ queryKey: ['binders'] })
    },
    onError: e => reportFailure(e, 'Update failed'),
  })

  useEffect(() => {
    if (!selectedCard) return undefined
    setSelectedCardTab('binder')
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setSelectedCard(null)
    }
    document.addEventListener('keydown', handleKeyDown)
    selectedCardCloseRef.current?.focus()
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [selectedCard?.binder_card_id, Boolean(selectedCard)])

  // Copies can change while the dialog is open: show the new counts, and close
  // once the card has left the binder.
  useEffect(() => {
    if (!data?.cards) return
    setSelectedCard(current => {
      if (!current?.binder_card_id) return current
      const fresh = data.cards.find(card => card.binder_card_id === current.binder_card_id)
      return fresh ? { ...current, ...fresh } : null
    })
  }, [data])

  const wishlistMutation = useMutation({
    mutationFn: ({ binderCardId, quantity = null }) => addBinderEntryToWishlist(parseInt(binderId), binderCardId, quantity),
    onSuccess: (result) => {
      if (result?.added > 0) {
        const copies = result?.added_copies ? ` (${result.added_copies} ${t('binderTypes.addedCopies')})` : ''
        toast.success((isWishlist ? t('binderTypes.addMissingToWishlist') : t('binderTypes.addToWishlist')) + ` ✓${copies}`)
      } else if (result?.skipped_complete > 0) {
        toast(t('binderTypes.alreadyCompleteInCollection'))
      } else {
        toast(t('binderTypes.alreadyInWishlist'))
      }
      invalidateCardState(queryClient)
      invalidateTcgdexFilterLanguages(queryClient)
      setQuantityDialog(current => current?.mode === 'wishlist' ? null : current)
    },
    onError: (e) => toast.error(apiErrorDetail(e, t('card.addFailed'))),
  })

  const bulkWishlistMutation = useMutation({
    mutationFn: () => addBinderCardsToWishlist(parseInt(binderId)),
    onSuccess: (result) => {
      const addedCopies = result.added_copies ?? result.added
      const summary = `${result.added} ${t('binderTypes.added')}, ${addedCopies} ${t('binderTypes.addedCopies')}, ${result.missing_copies || 0} ${t('binderTypes.missingCopies')}, ${result.skipped} ${t('binderTypes.skipped')}`
      if (result.added > 0) {
        toast.success(`${t('binderTypes.addMissingToWishlist')} ✓ (${summary})`)
      } else if (result.skipped_complete > 0 && result.skipped_existing === 0) {
        toast(`${t('binderTypes.alreadyCompleteInCollection')} (${summary})`)
      } else {
        toast(`${t('binderTypes.alreadyInWishlist')} (${summary})`)
      }
      invalidateCardState(queryClient)
      invalidateTcgdexFilterLanguages(queryClient)
    },
    onError: (e) => toast.error(apiErrorDetail(e, t('card.addFailed'))),
  })

  const convertWishlistMutation = useMutation({
    mutationFn: () => convertWishlistBinderToCollection(parseInt(binderId)),
    onSuccess: () => {
      toast.success(t('binderTypes.convertWishlistSuccess'))
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      queryClient.invalidateQueries({ queryKey: ['binders'] })
      queryClient.invalidateQueries({ queryKey: ['collection'] })
      queryClient.invalidateQueries({ queryKey: ['binder-print-optimization', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      setShowPrintOptimizer(false)
      setConversionTarget(null)
    },
    onError: (e) => {
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      toast.error(apiErrorDetail(e, t('binderTypes.convertWishlistFailed')))
    },
  })

  const convertCollectionMutation = useMutation({
    mutationFn: () => withRelease(token => convertCollectionBinderToWishlist(parseInt(binderId), token)),
    onSuccess: () => {
      toast.success(t('binderTypes.convertCollectionSuccess'))
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      queryClient.invalidateQueries({ queryKey: ['binders'] })
      queryClient.invalidateQueries({ queryKey: ['collection'] })
      queryClient.invalidateQueries({ queryKey: ['binder-print-optimization', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      setShowPrintOptimizer(false)
      setSelectedCard(null)
      setQuantityDialog(null)
      setConversionTarget(null)
    },
    onError: (e) => {
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      queryClient.invalidateQueries({ queryKey: ['binders'] })
      reportFailure(e, t('binderTypes.convertCollectionFailed'))
    },
  })

  const updatePickerQuantity = (id, value) => {
    setPickerQuantities(current => ({ ...current, [id]: value }))
  }

  const submitQuantityDialog = () => {
    if (!quantityDialog) return
    const items = binderPickerItemsWithQuantities(quantityDialog.items, pickerQuantities)
    if (!binderPickerQuantitiesAreValid(items)) {
      toast.error(t('wishlist.quantityInvalid'))
      return
    }
    wishlistMutation.mutate({ binderCardId: items[0].id, quantity: items[0].quantity })
  }

  const openWishlistQuantityDialog = (card) => {
    const item = {
      id: card.binder_card_id,
      name: card.name,
      subtitle: [card.set_name, card.number, card.variant, card.condition].filter(Boolean).join(' · '),
      image: resolveCardImageUrl(card),
    }
    setPickerQuantities({ [item.id]: '1' })
    setSelectedCard(null)
    setQuantityDialog({ mode: 'wishlist', items: [item] })
  }

  const importMutation = useMutation({
    mutationFn: (file) => importBinderCsv(parseInt(binderId), file),
    onSuccess: (result) => {
      const message = `CSV: ${result.added} added, ${result.updated} updated${result.skipped ? `, ${result.skipped} skipped` : ''}${result.failed ? `, ${result.failed} failed` : ''}`
      if (result.failed > 0 && result.errors?.length) {
        toast.error(`${message}: ${result.errors.slice(0, 2).join('; ')}`)
      } else {
        toast.success(message)
      }
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      queryClient.invalidateQueries({ queryKey: ['binders'] })
      setShowCsvImportModal(false)
    },
    onError: (e) => toast.error(getApiErrorMessage(e, 'CSV import failed')),
  })

  const exportMutation = useMutation({
    mutationFn: () => exportBinderCsv(parseInt(binderId)),
    onError: () => toast.error('CSV export failed'),
  })

  const { data: equivalentPrintsData, isLoading: equivalentPrintsLoading } = useQuery({
    queryKey: ['binder-entry-equivalents', binderId, binderType, selectedCard?.binder_card_id, pricePrimaryField],
    queryFn: () => getBinderEntryEquivalentPrints(parseInt(binderId), selectedCard.binder_card_id, { price_field: pricePrimaryField }),
    enabled: (isWishlist || isCollection) && !!selectedCard?.binder_card_id,
  })

  const switchPrintMutation = useMutation({
    mutationFn: ({ binderCardId, cardId, collectionItemId }) => withRelease(token => switchBinderEntryCard(parseInt(binderId), binderCardId, cardId, collectionItemId, token)),
    onSuccess: () => {
      toast.success(t('binderTypes.printSwitched') + ' ✓')
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      queryClient.invalidateQueries({ queryKey: ['binders'] })
      setSelectedCard(null)
    },
    onError: e => reportFailure(e, t('binderTypes.printSwitchFailed')),
  })

  const { data: printOptimizationData, isLoading: printOptimizationLoading, isError: printOptimizationError, error: printOptimizationErrorData } = useQuery({
    queryKey: ['binder-print-optimization', binderId, pricePrimaryField],
    queryFn: () => getBinderPrintOptimization(parseInt(binderId), { price_field: pricePrimaryField }),
    enabled: (isWishlist || isCollection) && showPrintOptimizer,
    retry: false,
  })

  useEffect(() => {
    if (!showPrintOptimizer || !printOptimizationData) return
    setSelectedPrintOptimizationIds((printOptimizationData.recommendations || []).map(item => item.binder_card_id))
  }, [showPrintOptimizer, printOptimizationData])

  const applyPrintOptimizationMutation = useMutation({
    mutationFn: (selectedIds) => withRelease(token => applyBinderPrintOptimization(parseInt(binderId), selectedIds, { price_field: pricePrimaryField, release_placed: token })),
    onSuccess: (result) => {
      toast.success(`${t('binderTypes.optimizePrintsApplied')} ✓ (${result.applied} ${t('binderTypes.updated')}, ${result.skipped} ${t('binderTypes.skipped')}, ${formatPrice(result.total_savings || 0)})`)
      queryClient.invalidateQueries({ queryKey: ['binder-cards', binderId] })
      invalidateTcgdexFilterLanguages(queryClient)
      queryClient.invalidateQueries({ queryKey: ['binders'] })
      queryClient.invalidateQueries({ queryKey: ['binder-print-optimization', binderId] })
      setShowPrintOptimizer(false)
    },
    onError: e => reportFailure(e, t('binderTypes.optimizePrintsFailed')),
  })

  useEffect(() => {
    if (binderType === 'deck') navigate(`/decks/${binderId}`, { replace: true })
  }, [binderId, binderType, navigate])

  // A planned binder entry names a card, not a copy, so it only resolves when
  // exactly one owned row could be meant.
  const ownedItemFor = (collectionItemId, cardId) => {
    const items = collectionData || []
    if (collectionItemId) return items.find(item => item.id === collectionItemId)
    const matches = items.filter(item => item.card_id === cardId)
    return matches.length === 1 ? matches[0] : undefined
  }
  const editingItem = (collectionData || []).find(item => item.id === editingItemId)
  const selectedOwnedItem = selectedCard ? ownedItemFor(selectedCard.collection_item_id, selectedCard.card_id || selectedCard.id) : undefined
  // Only one dialog at a time: the editor replaces the binder card dialog.
  const editItem = (itemId) => {
    setSelectedCard(null)
    setEditingItemId(itemId)
  }
  const closeEditor = () => {
    setEditingItemId(null)
    for (const key of ['binder-cards', 'binder-layout', 'binder-entry-equivalents', 'binders']) queryClient.invalidateQueries({ queryKey: [key] })
  }

  // Observes the snapshot BinderLayoutPanel already loads; it never fetches.
  const { data: layoutSnapshot } = useQuery({ queryKey: ['binder-layout', String(binderId)], queryFn: () => getBinderLayout(binderId), enabled: false })
  // With pages, each location row removes one named copy. Removing the whole
  // entry would be refused as soon as one copy is placed, so it is not offered.
  // An older unlinked entry can never be placed and still needs it.
  const removesByLocation = isCollection && Boolean(layoutSnapshot?.layout) && Boolean(selectedCard?.collection_item_id)
  // The copy the dialog was opened from, while it is still in that slot.
  const tappedPlacement = layoutSnapshot?.placements?.find(p => p.id === selectedCard?.placement_id)
  const selectedEntry = layoutSnapshot?.entries?.find(e => e.binder_card_id === selectedCard?.binder_card_id)
  // Pages need the height: the totals shrink to one line above them.
  const pagesView = isCollection && binderView === 'pages'

  const movable = pagesView && selectedEntry && !selectedEntry.unresolved && (tappedPlacement || selectedEntry.unplaced_quantity > 0)
  const moveSelected = () => {
    setMoveRequest({ binder_card_id: selectedCard.binder_card_id, placement_id: tappedPlacement?.id })
    setSelectedCard(null)
  }

  const cards = data?.cards || []
  const unavailableCollectionItemIds = new Set(data?.unavailable_collection_item_ids || [])
  const ownedCount = data?.owned_count ?? cards.reduce((sum, c) => sum + Math.min(c.owned_quantity || 0, c.required_quantity || 1), 0)
  const totalCount = data?.total_required_count ?? data?.total_count ?? cards.length
  const uniqueCount = data?.unique_count ?? new Set(cards.map(card => card.id)).size
  const missingCount = data?.missing_count ?? cards.reduce((sum, c) => sum + (c.missing_quantity || 0), 0)
  const binderValue = data?.binder_value ?? cards.reduce((sum, c) => sum + ((c.price_market || 0) * (isWishlist ? (c.required_quantity || 1) : (c.quantity || 0))), 0)
  const currentValue = data?.current_value ?? cards.reduce((sum, c) => sum + ((c.price_market || 0) * (isWishlist ? Math.min(c.owned_quantity || 0, c.required_quantity || 1) : (c.quantity || 0))), 0)
  const costToComplete = data?.cost_to_complete ?? cards.reduce((sum, c) => sum + ((c.price_market || 0) * (c.missing_quantity || 0)), 0)
  const displayedValue = isWishlist ? costToComplete : binderValue
  const hasMissingPriceData = cards.length > 0 && displayedValue === 0 && (!isWishlist || missingCount > 0) && cards.some(c => !c.price_market || c.price_market <= 0)
  const hasMissingCurrentValueData = isWishlist && ownedCount > 0 && currentValue === 0 && cards.some(c => (c.owned_quantity || 0) > 0 && (!c.price_market || c.price_market <= 0))
  const progressPct = totalCount > 0 ? Math.round((ownedCount / totalCount) * 100) : 0
  const canConvertWishlist = canConvertWishlistBinder(isWishlist, totalCount, missingCount)
  const binderSets = [...new Set(cards.map(c => c.set_name || c.set_id).filter(Boolean))].sort()
  const printOptimizationRecommendations = printOptimizationData?.recommendations || []
  const selectedPrintOptimizationIdSet = new Set(selectedPrintOptimizationIds)
  const selectedPrintOptimizationCount = printOptimizationRecommendations.filter(item => selectedPrintOptimizationIdSet.has(item.binder_card_id)).length
  const selectedPrintOptimizationSavings = printOptimizationRecommendations.reduce(
    (sum, item) => selectedPrintOptimizationIdSet.has(item.binder_card_id) ? sum + (item.total_savings || 0) : sum,
    0
  )
  const allPrintOptimizationsSelected = printOptimizationRecommendations.length > 0 && selectedPrintOptimizationCount === printOptimizationRecommendations.length
  const visibleCards = sortBinderCards(cards.filter(card => {
    const query = normalizeSearchText(binderFilterQuery)
    if (query && ![card.name, card.set_name, card.set_id, card.number].some(value => textIncludes(value, query))) return false
    if (binderFilterSet && (card.set_name || card.set_id) !== binderFilterSet) return false
    if (binderFilterStatus === 'owned' && (card.missing_quantity || 0) > 0) return false
    if (binderFilterStatus === 'missing' && (card.missing_quantity || 0) === 0) return false
    return true
  }), binderSortBy, { isWishlist })

  const bulkRemoval = useBulkRemoval({
    items: visibleCards, kind: 'binder', scopeKey: `binder:${binderId}`, t,
    remove: (ids, token, options) => bulkRemoveBinderEntries(binderId, ids, token, options),
    blocked: removeMutation.isPending || updateEntryMutation.isPending || importMutation.isPending || applyPrintOptimizationMutation.isPending || pickerSelectionMutation.isPending,
    offerCollectionRemoval: isCollection,
  })

  useEffect(() => {
    if (binderView === 'pages' && bulkRemoval.active) bulkRemoval.cancel()
  }, [binderView, bulkRemoval.active])

  useEffect(() => {
    if (showSearch && bulkRemoval.active) bulkRemoval.cancel()
  }, [showSearch, bulkRemoval.active])

  const toggleAddMode = () => {
    if (showSearch) {
      setShowSearch(false)
      return
    }
    if (bulkRemoval.active) {
      if (bulkRemoval.locked) return
      bulkRemoval.cancel()
    }
    setShowActions(false)
    setPickerOutcome(null)
    setShowSearch(true)
  }

  if (isLoading) return <div className="skeleton h-64 rounded-xl" />
  if (binderType === 'deck') return <div className="skeleton h-64 rounded-xl" />

  const changeRequiredQuantity = (card, delta) => {
    const maximum = isCollection ? (card.max_assignable_quantity || 1) : 99
    const next = Math.max(1, Math.min(maximum, (card.required_quantity || 1) + delta))
    updateEntryMutation.mutate({ binderCardId: card.binder_card_id, requiredQuantity: next })
  }

  const handleImportFile = (event) => {
    const file = event.target.files?.[0]
    if (file) importMutation.mutate(file)
    event.target.value = ''
  }

  const togglePrintOptimizationSelection = (binderCardId) => {
    setSelectedPrintOptimizationIds(prev => prev.includes(binderCardId)
      ? prev.filter(id => id !== binderCardId)
      : [...prev, binderCardId]
    )
  }

  const toggleAllPrintOptimizations = () => {
    setSelectedPrintOptimizationIds(allPrintOptimizationsSelected ? [] : printOptimizationRecommendations.map(item => item.binder_card_id))
  }

  // Buttons beside the title on wider screens, a menu on phones.
  const headerActions = [
    isCollection && { key: 'convert', icon: Star, label: t('binderTypes.convertCollection'), short: t('binderTypes.convertCollection'), disabled: convertCollectionMutation.isPending, run: () => setConversionTarget('wishlist') },
    { key: 'optimize', icon: Star, label: t('binderTypes.optimizePrints'), short: t('binderTypes.optimizeShort'), disabled: cards.length === 0, run: () => setShowPrintOptimizer(true) },
    isWishlist && { key: 'missing', icon: Heart, label: t('binderTypes.addMissingToWishlist'), short: t('binderTypes.addMissingShort'), disabled: bulkWishlistMutation.isPending || cards.length === 0, run: () => bulkWishlistMutation.mutate() },
    { key: 'import', icon: Upload, label: t('binderTypes.importCsv'), short: 'CSV', disabled: importMutation.isPending, run: () => setShowCsvImportModal(true) },
    { key: 'export', icon: Download, label: t('binderTypes.exportCsv'), short: 'CSV', disabled: exportMutation.isPending || cards.length === 0, run: () => exportMutation.mutate() },
  ].filter(Boolean)

  return (
    <div className={`space-y-4 ${showSearch ? 'pb-56 sm:pb-6' : bulkRemoval.active ? 'pb-48 lg:pb-6' : 'pb-6'}`}>
      {!pagesView && <button onClick={() => navigate('/binders')} className="btn-ghost hidden py-1.5 text-sm sm:inline-flex">
        <ArrowLeft size={14} /> {t('nav.binders')}
      </button>}

      <header className={`flex items-start justify-between gap-3 sm:flex-wrap ${showSearch ? 'flex-wrap' : ''} ${bulkRemoval.active ? 'lg:sticky lg:top-3 lg:z-30' : ''}`}>
        <div className={`min-w-0 flex-1 sm:flex-initial ${showSearch ? 'basis-full sm:basis-auto' : ''}`}>
          <div className="flex items-center gap-2 sm:flex-wrap">
            <button type="button" onClick={() => navigate('/binders')} className={`btn-ghost min-h-11 min-w-11 shrink-0 px-2 py-1.5 sm:min-h-0 sm:min-w-0 ${pagesView ? '' : 'sm:hidden'}`} aria-label={t('nav.binders')} title={t('nav.binders')}><ArrowLeft size={16} aria-hidden /></button>
            <div className="hidden h-3 w-3 flex-shrink-0 rounded-full sm:block" style={{ backgroundColor: binder?.color }} />
            {binder?.icon_pokemon_id ? (
              <BinderIcon binder={binder} size={32} />
            ) : isWishlist ? (
              <Star size={20} className="flex-shrink-0" style={{ color: binder?.color }} />
            ) : (
              <Package size={20} className="flex-shrink-0" style={{ color: binder?.color }} />
            )}
            <h1 className="min-w-0 break-words text-xl font-bold leading-tight text-text-primary sm:truncate">{binder?.name}</h1>
            <span className={`hidden text-xs px-2 py-0.5 rounded-full font-medium flex-shrink-0 sm:inline ${
              isWishlist ? 'bg-yellow/20 text-yellow' : 'bg-blue/20 text-blue'
            }`}>
              {isWishlist ? `⭐ ${t('binderTypes.planned')}` : `📦 ${t('binderTypes.collection')}`}
            </span>
          </div>
          {binder?.description && <p className="text-sm text-text-secondary mt-1">{binder.description}</p>}
          <p className="text-xs text-text-muted mt-1">{formatBinderCountSummary(totalCount, uniqueCount, t)}{pagesView && ` · ${binderMessage(t, 'binderValueLine', { value: hasMissingPriceData ? t('binderTypes.noPriceData') : formatPrice(displayedValue) })}`}</p>
        </div>
        {showSearch ? (
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <span className="rounded-full bg-brand-red/15 px-2.5 py-1 text-xs font-medium text-brand-red">{t('binderTypes.addingCards')}</span>
            <button type="button" onClick={toggleAddMode} className="btn-secondary min-h-11 flex-shrink-0 px-3 sm:min-h-0 sm:px-4" aria-expanded="true">
              <X size={16} aria-hidden /> <span>{t('common.close')}</span>
            </button>
          </div>
        ) : (
        <div className="flex shrink-0 items-center gap-2 sm:shrink sm:flex-wrap">
          {!pagesView && <div className="hidden sm:block"><BulkRemovalToggle selection={bulkRemoval} empty={visibleCards.length === 0} /></div>}
          <button
            onClick={toggleAddMode}
            className="btn-primary min-h-11 flex-shrink-0 px-3 sm:min-h-0 sm:px-4"
            title={t('binders.addCards')}
            disabled={bulkRemoval.active && bulkRemoval.locked}
          >
            <Plus size={16} aria-hidden /> <span className="sr-only sm:not-sr-only">{t('binders.addCards')}</span>
          </button>
          {!bulkRemoval.active && headerActions.map(({ key, icon: Icon, label: actionLabel, short, disabled, run }) => (
            <button key={key} type="button" onClick={run} className="btn-ghost hidden flex-shrink-0 px-2 sm:inline-flex" disabled={disabled} title={actionLabel} aria-label={actionLabel}>
              <Icon size={16} className="flex-shrink-0" aria-hidden /> {short}
            </button>
          ))}
          {!bulkRemoval.active && <button ref={actionsButtonRef} type="button" className="btn-ghost min-h-11 min-w-11 px-0 sm:hidden" aria-haspopup="dialog" aria-label={t('binderTypes.moreActions')} title={t('binderTypes.moreActions')} onClick={() => setShowActions(true)}>
            <MoreHorizontal size={18} aria-hidden />
          </button>}
          <input ref={fileInputRef} type="file" accept=".csv,text/csv" className="hidden" onChange={handleImportFile} />
          {bulkRemoval.active && <BulkRemovalActions selection={bulkRemoval} empty={visibleCards.length === 0} />}
        </div>
        )}
      </header>

      <CardListPicker
        key={binderType}
        open={showSearch}
        title={isWishlist ? t('binderTypes.addAnyCard') : t('binderTypes.addFromCollection')}
        collection={collectionData || []}
        existingCardIds={isWishlist ? [] : cards.map(card => card.id)}
        chooseFinish={isWishlist}
        unavailableCollectionItemIds={unavailableCollectionItemIds}
        maxQuantityById={availableCollectionItemQuantities}
        selectionMode={isWishlist ? 'card' : 'collection-item'}
        allowCatalog={isWishlist}
        showSelectAll
        feedback={pickerFeedback}
        onDroppedUnavailable={handlePickerDropped}
        onSubmit={items => pickerSelectionMutation.mutateAsync({ items })}
        isSubmitting={pickerSelectionMutation.isPending}
        t={t}
        label={label}
      />

      {!showSearch && <Modal isOpen={showActions} onClose={() => setShowActions(false)} title={t('binderTypes.moreActions')} size="sm">
        <div className="flex flex-col gap-2 p-4">
          {[
            ...(pagesView ? [] : [{ key: 'select', icon: CheckSquare, label: bulkRemoval.label('select'), disabled: visibleCards.length === 0 || bulkRemoval.locked, run: bulkRemoval.enter }]),
            ...headerActions,
          ].map(({ key, icon: Icon, label: actionLabel, disabled, run }) => (
            <button key={key} type="button" className="btn-ghost min-h-11 w-full justify-start" disabled={disabled} onClick={() => {
              // A dialog opened from here returns focus to the menu button.
              actionsButtonRef.current?.focus()
              setShowActions(false)
              run()
            }}>
              <Icon size={16} aria-hidden /> {actionLabel}
            </button>
          ))}
        </div>
      </Modal>}

      {!showSearch && !pagesView && <div data-testid="binder-stats" className={isWishlist ? "grid grid-cols-2 md:grid-cols-5 gap-2" : "grid grid-cols-2 md:grid-cols-4 gap-2"}>
        <div className="card p-3"><p className="text-xs text-text-muted">{t('binderTypes.required')}</p><p className="text-lg font-bold text-text-primary">{totalCount}</p></div>
        <div className="card p-3"><p className="text-xs text-text-muted">{t('binderTypes.owned')}</p><p className="text-lg font-bold text-green">{ownedCount}</p></div>
        <div className="card p-3"><p className="text-xs text-text-muted">{t('binderTypes.missing')}</p><p className="text-lg font-bold text-brand-red">{missingCount}</p></div>
        {isWishlist && (
          <div className="card p-3">
            <p className="text-xs text-text-muted">{t('binderTypes.currentValue')}</p>
            <p className={`text-lg font-bold ${hasMissingCurrentValueData ? 'text-text-muted' : 'text-yellow'}`}>
              {hasMissingCurrentValueData ? t('binderTypes.noPriceData') : formatPrice(currentValue)}
            </p>
          </div>
        )}
        <div className="card p-3">
          <p className="text-xs text-text-muted">{isWishlist ? t('binderTypes.costToComplete') : t('binderTypes.binderValue')}</p>
          <p className={`text-lg font-bold ${hasMissingPriceData ? 'text-text-muted' : 'text-yellow'}`}>
            {hasMissingPriceData ? t('binderTypes.noPriceData') : formatPrice(displayedValue)}
          </p>
        </div>
      </div>}

      {!showSearch && isWishlist && cards.length > 0 && (
        <div className="card space-y-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-medium text-text-primary">{t('binderTypes.progress')}</span>
            <span className="text-sm text-text-secondary">
              {ownedCount} {t('binderTypes.ownedOf')} {totalCount} {t('binderTypes.cards')} ({progressPct}%)
            </span>
          </div>
          <div className="w-full bg-border rounded-full h-3">
            <div className="bg-green h-3 rounded-full transition-all duration-500" style={{ width: `${progressPct}%` }} />
          </div>
          <div className="flex justify-between text-xs text-text-muted mt-1">
            <span className="text-green">{ownedCount} {t('binderTypes.owned')}</span>
            <span className="text-brand-red">{missingCount} {t('binderTypes.missing')}</span>
          </div>
          {canConvertWishlist && (
            <div className="flex items-center justify-between gap-3 border-t border-border pt-3 flex-wrap">
              <p className="text-xs text-green">{t('binderTypes.convertWishlistReady')}</p>
              <button
                type="button"
                className="btn-primary justify-center"
                disabled={convertWishlistMutation.isPending}
                onClick={() => setConversionTarget('collection')}
              >
                <Package size={16} /> {t('binderTypes.convertWishlist')}
              </button>
            </div>
          )}
        </div>
      )}

      {!showSearch && isCollection && binder && <BinderLayoutPanel
        binder={binder}
        membershipSnapshot={data}
        onViewChange={setBinderView}
        onOpen={(entry, placement) => setSelectedCard({ ...(cards.find(card => card.binder_card_id === entry.binder_card_id) || { ...entry, id: entry.card_id }), placement_id: placement?.id })}
        fillItems={fillItems}
        moveRequest={moveRequest}
        onMoveRequestDone={() => setMoveRequest(null)}
        onEdit={entry => editItem(entry.collection_item_id)}
      />}

      {!showSearch && (binderView !== 'pages' || !isCollection) && <>

      {cards.length > 0 && (
        <>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setBadgeLegendOpen(open => !open)}
              className={`btn-ghost px-3 py-2 text-sm ${
                badgeLegendOpen ? 'border-brand-red/30 bg-brand-red/10 text-brand-red' : ''
              }`}
              aria-expanded={badgeLegendOpen}
              aria-controls="private-binder-card-badge-legend"
            >
              <HelpCircle size={15} />
              <span>{t('setDetail.badgeLegend')}</span>
            </button>
          </div>
          {badgeLegendOpen && (
            <div id="private-binder-card-badge-legend" className="card p-3">
              <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-text-muted">
                {t('setDetail.badgeLegend')}
              </p>
              <CardLegend
                collapsible={false}
                showWishlist={false}
                showQuantity={!isCollection}
                showSelection={showSearch}
                showBinderProgress={isWishlist}
              />
              {isCollection && <div className="mt-3 flex items-center gap-2 border-t border-border pt-3">
                <span className="inline-flex flex-shrink-0 items-center rounded-full bg-green/80 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white shadow-xs">
                  2x
                </span>
                <span className="text-xs leading-tight text-text-secondary">
                  {t('binderTypes.amountInBinder')}
                </span>
              </div>}
            </div>
          )}
        </>
      )}

      <BulkRemovalToolbar selection={bulkRemoval} kind="binder" empty={visibleCards.length === 0} />

      {cards.length > 0 && (
        <div className="card p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <input
            type="text"
            value={binderFilterQuery}
            onChange={(e) => setBinderFilterQuery(e.target.value)}
            placeholder={t('binderTypes.filterBinderCards')}
            className="input text-sm py-2"
          />
          <select aria-label={t('binderTypes.allSets')} className="select text-sm py-2" value={binderFilterSet} onChange={(e) => updateBinderFilter('binderFilterSet', e.target.value)}>
            <option value="">{t('binderTypes.allSets')}</option>
            {binderSets.map(setName => <option key={setName} value={setName}>{setName}</option>)}
          </select>
          <select aria-label={t('binderTypes.allStatuses')} className="select text-sm py-2" value={binderFilterStatus} onChange={(e) => updateBinderFilter('binderFilterStatus', e.target.value)}>
            <option value="">{t('binderTypes.allStatuses')}</option>
            <option value="owned">{t('binderTypes.ownedComplete')}</option>
            <option value="missing">{t('binderTypes.missingCards')}</option>
          </select>
          <select
            className="select text-sm py-2"
            value={binderSortBy}
            onChange={(e) => setBinderSortBy(e.target.value)}
            aria-label={t('binderTypes.sortBy')}
          >
            {BINDER_SORT_OPTIONS
              .filter(option => isCollection || option !== 'variant_asc')
              .map(option => (
                <option key={option} value={option}>{t(`binderTypes.sort.${option}`)}</option>
              ))}
          </select>
          <div className="flex flex-wrap items-center sm:col-span-2 lg:col-span-4">
            <button type="button" className="btn-ghost" onClick={clearBinderFilters}>{t('common.clear')}</button>
          </div>
        </div>
      )}

      {cards.length === 0 ? (
        <div className="card text-center py-20">
          <p className="text-text-muted">
            {isWishlist ? `⭐ ${t('binderTypes.emptyPlanned')}` : `📦 ${t('binderTypes.emptyCollection')}`}
          </p>
          <p className="text-xs text-text-muted mt-1">
            {isWishlist ? t('binderTypes.addAnyCard') : t('binderTypes.addFromCollection')}
          </p>
        </div>
      ) : visibleCards.length === 0 ? (
        <div className="card text-center py-12 text-text-muted">{t('common.noResults')}</div>
      ) : (
        <CardListGallery
          entries={isWishlist && !bulkRemoval.active ? groupPlannedEntries(visibleCards) : visibleCards}
          selection={bulkRemoval}
          mode={isWishlist ? 'planned' : 'physical'}
          onOpen={card => setSelectedCard(card.finish_requirements?.[0] || card)}
          t={t}
          formatPrice={formatPrice}
          pricePrimaryField={pricePrimaryField}
        />
      )}
      </>}

      {showCsvImportModal && (
        <BinderCsvImportModal
          t={t}
          listType={isWishlist ? 'planned' : 'collection'}
          onClose={() => setShowCsvImportModal(false)}
          onChooseFile={() => fileInputRef.current?.click()}
          onDownloadTemplate={downloadBinderCsvTemplate}
          isImporting={importMutation.isPending}
        />
      )}

      {showPrintOptimizer && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs md:flex md:items-center md:justify-center md:bg-black/80" onClick={() => setShowPrintOptimizer(false)}>
          <div
            className="fixed bottom-0 left-0 right-0 rounded-t-2xl max-h-[90dvh] overflow-y-auto bg-bg-surface border-t border-border md:static md:rounded-2xl md:border md:max-w-3xl md:w-full md:max-h-[85vh]"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex justify-center pt-3 pb-1 md:hidden"><div className="w-10 h-1 bg-border rounded-full" /></div>
            <div className="p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-base font-bold text-text-primary">{t('binderTypes.optimizePrints')}</h2>
                  <p className="text-xs text-text-secondary mt-1">{t('binderTypes.optimizePrintsHelp')}</p>
                </div>
                <button onClick={() => setShowPrintOptimizer(false)} className="text-text-muted hover:text-text-primary flex-shrink-0 p-1" aria-label={t('common.close')}>
                  <X size={18} />
                </button>
              </div>

              {printOptimizationLoading && <p className="text-sm text-text-muted text-center py-6">{t('binderTypes.optimizingPrints')}</p>}

              {printOptimizationError && (
                <p className="rounded-xl bg-brand-red/10 p-4 text-sm text-brand-red text-center">
                  {apiErrorDetail(printOptimizationErrorData, t('binderTypes.optimizePrintsFailed'))}
                </p>
              )}

              {!printOptimizationLoading && !printOptimizationError && (printOptimizationData?.recommendations || []).length === 0 && (
                <p className="rounded-xl bg-bg-card/60 p-4 text-sm text-text-muted text-center">{t('binderTypes.noPrintOptimizations')}</p>
              )}

              {!printOptimizationError && (printOptimizationData?.recommendations || []).length > 0 && (
                <>
                  <div className="rounded-xl bg-yellow/10 px-3 py-2 text-xs text-yellow space-y-1">
                    <p>{t('binderTypes.optimizePrintsSummary')}: {printOptimizationData.change_count} · {formatPrice(printOptimizationData.total_savings || 0)}</p>
                    <p>{t('binderTypes.selectedOptimizationSummary')}: {selectedPrintOptimizationCount} · {formatPrice(selectedPrintOptimizationSavings)}</p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs text-text-secondary">
                    <input
                      type="checkbox"
                      className="accent-brand-red"
                      checked={allPrintOptimizationsSelected}
                      onChange={toggleAllPrintOptimizations}
                    />
                    {t('binderTypes.selectAllOptimizations')}
                  </label>
                  <div className="space-y-2 max-h-[50vh] overflow-y-auto pr-1">
                    {printOptimizationData.recommendations.map((item) => {
                      const isSelected = selectedPrintOptimizationIdSet.has(item.binder_card_id)
                      return (
                        <div key={item.binder_card_id} className={`rounded-xl border p-3 ${isSelected ? 'border-yellow/40 bg-yellow/5' : 'border-border bg-bg-card/60'}`}>
                          <div className="flex items-start gap-3">
                            <input
                              type="checkbox"
                              className="mt-2 accent-brand-red"
                              checked={isSelected}
                              onChange={() => togglePrintOptimizationSelection(item.binder_card_id)}
                              aria-label={t('cardSearch.select')}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_32px_minmax(0,1fr)_auto] md:items-center">
                                <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-bg-elevated/50 p-2">
                                  <CollectionCardDisplay variant="compact-artwork" item={{ id: item.current.collection_item_id, has_scan_photo: item.current.has_scan_photo, card: item.current.card }} card={item.current} image={resolveCardImageUrl(item.current)} alt={item.current.name} variantEffectSource={item.current.variant} />
                                  <div className="min-w-0">
                                    <p className="text-[9px] font-bold uppercase tracking-wide text-text-muted">{t('binderTypes.currentPrint')}</p>
                                    <p className="truncate text-xs font-semibold text-text-primary">{item.current.set_name || item.current.set_id} #{item.current.number}</p>
                                    <p className="text-[11px] text-text-muted">{item.current_price ? formatPrice(item.current_price) : t('binderTypes.noPriceDataShort')}</p>
                                    {(item.current.variant || item.current.condition) && <p className="truncate text-[10px] text-text-muted">{[item.current.variant, item.current.condition].filter(Boolean).join(' · ')}</p>}
                                  </div>
                                </div>
                                <span className="mx-auto text-sm font-bold text-green">
                                  <span className="md:hidden">↓</span>
                                  <span className="hidden md:inline">→</span>
                                </span>
                                <div className="flex min-w-0 items-center gap-2 rounded-lg border border-green/30 bg-green/5 p-2">
                                  <CollectionCardDisplay variant="compact-artwork" item={{ id: item.suggested.collection_item_id, has_scan_photo: item.suggested.has_scan_photo, card: item.suggested.card }} card={item.suggested} image={resolveCardImageUrl(item.suggested)} alt={item.suggested.name} variantEffectSource={item.suggested.variant} />
                                  <div className="min-w-0">
                                    <p className="text-[9px] font-bold uppercase tracking-wide text-green">{t('binderTypes.suggestedPrint')}</p>
                                    <p className="truncate text-xs font-semibold text-text-primary">{item.suggested.set_name || item.suggested.set_id} #{item.suggested.number}</p>
                                    <p className="text-[11px] text-green">{formatPrice(item.suggested_price)}</p>
                                    {(item.suggested.variant || item.suggested.condition) && <p className="truncate text-[10px] text-text-muted">{[item.suggested.variant, item.suggested.condition].filter(Boolean).join(' · ')}</p>}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="btn-ghost justify-center border-green/30 text-green"
                                  disabled={applyPrintOptimizationMutation.isPending}
                                  onClick={() => applyPrintOptimizationMutation.mutate([item.binder_card_id])}
                                >
                                  {t('binderTypes.switchPrint')}
                                </button>
                              </div>
                              <p className="mt-2 text-[11px] text-text-muted">
                                {item.required_quantity}x · {t('binderTypes.estimatedSavings')}: {formatPrice(item.total_savings)}
                              </p>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button type="button" className="btn-ghost justify-center" onClick={() => setShowPrintOptimizer(false)}>{t('common.cancel')}</button>
                    <button
                      type="button"
                      className="btn-primary justify-center"
                      disabled={applyPrintOptimizationMutation.isPending || selectedPrintOptimizationCount === 0}
                      onClick={() => applyPrintOptimizationMutation.mutate(selectedPrintOptimizationIds)}
                    >
                      {applyPrintOptimizationMutation.isPending ? t('binderTypes.optimizingPrints') : t('binderTypes.applyOptimization')}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <CardSelectionQuantityModal
        t={t}
        items={quantityDialog?.items || []}
        quantities={pickerQuantities}
        onQuantityChange={updatePickerQuantity}
        onClose={() => setQuantityDialog(null)}
        onSubmit={submitQuantityDialog}
        isSubmitting={pickerSelectionMutation.isPending || wishlistMutation.isPending}
      />

      <BinderConversionModal
        t={t}
        target={conversionTarget}
        onClose={() => setConversionTarget(null)}
        onConfirm={() => {
          if (conversionTarget === 'collection') convertWishlistMutation.mutate()
          else if (conversionTarget === 'wishlist') convertCollectionMutation.mutate()
        }}
        isSubmitting={convertWishlistMutation.isPending || convertCollectionMutation.isPending}
      />

      {editingItem && <CollectionEditModal key={editingItem.id} item={editingItem} onClose={closeEditor} />}

      {selectedCard && (
        <CardDialog
          card={selectedCard}
          image={selectedCardImage}
          imageOverlay={selectedCardImage === selectedCardPhotoUrl && (
            <OwnPhotoOverlayBadge t={t} />
          )}
          imageAccessory={selectedCardPhotoUrl && selectedCardHasReference ? (
            <div className="grid grid-cols-2 gap-2" role="group" aria-label={t('collection.photoSource')}>
              <button
                type="button"
                onClick={() => setSelectedImageSource('catalogue')}
                aria-pressed={selectedImageSource === 'catalogue'}
                className={clsx(
                  'cursor-pointer rounded-lg border px-2 py-2 text-xs font-bold transition-colors',
                  selectedImageSource === 'catalogue'
                    ? 'border-brand-red bg-brand-red/15 text-brand-red'
                    : 'border-border bg-bg-card text-text-secondary hover:bg-bg-elevated'
                )}
              >
                {t('collection.cataloguePhoto')}
              </button>
              <button
                type="button"
                onClick={() => setSelectedImageSource('own')}
                aria-pressed={selectedImageSource === 'own'}
                className={clsx(
                  'cursor-pointer rounded-lg border px-2 py-2 text-xs font-bold transition-colors',
                  selectedImageSource === 'own'
                    ? 'border-brand-red bg-brand-red/15 text-brand-red'
                    : 'border-border bg-bg-card text-text-secondary hover:bg-bg-elevated'
                )}
              >
                {t('collection.myCardPhoto')}
              </button>
            </div>
          ) : null}
          variantEffectSource={selectedCard.variant}
          price={selectedCard.price_market > 0 ? formatPrice(selectedCard.price_market) : null}
          tabs={[
            { id: 'binder', label: t('cardTabs.binder') },
            ...((isWishlist || isCollection) ? [{ id: 'equivalents', label: t('cardTabs.equivalents') }] : []),
          ]}
          activeTab={selectedCardTab}
          onTabChange={setSelectedCardTab}
          onClose={() => setSelectedCard(null)}
          closeButtonRef={selectedCardCloseRef}
        >
          {selectedCardTab === 'binder' && (
            <div className="space-y-4">
              {isCollection && <CardLocations cardId={selectedCard.card_id || selectedCard.id} collectionItemId={selectedCard.collection_item_id} currentPlacementId={tappedPlacement?.id} version={selectedCard.required_quantity} onNavigate={() => setSelectedCard(null)} />}
                <div className="space-y-3 text-sm">
                  {isWishlist && <div className="space-y-2">
                    {cards.filter(entry => entry.id === selectedCard.id).map(entry => (
                      <div key={entry.binder_card_id} data-finish-requirement={entry.variant || 'any'} className="rounded-lg border border-border p-3">
                        <button type="button" className="btn-ghost mb-2 px-2 py-1" aria-label={entry.variant || t('binderTypes.anyFinish')} aria-pressed={entry.binder_card_id === selectedCard.binder_card_id} onClick={() => setSelectedCard(entry)}>
                          {entry.variant ? <FinishBadge variant={entry.variant} showQuantity={false} /> : null}
                          {entry.variant || t('binderTypes.anyFinish')}
                        </button>
                        <dl className="grid grid-cols-3 gap-2 text-xs">
                          {[['required', entry.required_quantity || 1], ['owned', entry.owned_quantity || 0], ['missing', entry.missing_quantity || 0]].map(([key, value]) => (
                            <div key={key}><dt className="text-text-muted">{t(`binderTypes.${key}`)}</dt><dd className="font-bold text-text-primary">{value}</dd></div>
                          ))}
                        </dl>
                      </div>
                    ))}
                  </div>}
                  {(isWishlist || (isCollection && selectedCard.collection_item_id)) ? (
                    <div>
                      <p className="text-xs text-text-muted mb-1">{isCollection ? t('binderTypes.amountInBinder') : `${selectedCard.variant || t('binderTypes.anyFinish')} · ${t('binderTypes.requiredInBinder')}`}</p>
                      <div className="flex items-center gap-2">
                        <button className="btn-ghost px-2" onClick={() => changeRequiredQuantity(selectedCard, -1)} disabled={updateEntryMutation.isPending || (selectedCard.required_quantity || 1) <= 1}><Minus size={14} /></button>
                        <span className="text-lg font-bold text-text-primary min-w-8 text-center">{selectedCard.required_quantity || 1}</span>
                        <button className="btn-ghost px-2" onClick={() => changeRequiredQuantity(selectedCard, 1)} disabled={updateEntryMutation.isPending || (selectedCard.required_quantity || 1) >= (isCollection ? (selectedCard.max_assignable_quantity || 1) : 99)}><Plus size={14} /></button>
                      </div>
                      {isCollection && <p className="mt-1 text-xs text-text-muted">{binderMessage(t, 'collectionCopies', { owned: selectedCard.collection_quantity || 0, free: selectedCard.available_quantity || 0 })}</p>}
                    </div>
                  ) : null}
                  <p className="text-xs text-text-muted">
                    {t('binderTypes.marketPrice')}: {selectedCard.price_market > 0 ? (
                      <span className="text-green font-semibold">{formatPrice(selectedCard.price_market)}</span>
                    ) : (
                      <span>{t('binderTypes.noPriceData')}</span>
                    )}
                  </p>
                  {(selectedCard.variant || selectedCard.condition) && <p className="text-xs text-text-muted">{[selectedCard.variant, selectedCard.condition].filter(Boolean).join(' · ')}</p>}
                  <PrintingDetailBadges details={selectedCard.printing_details} />
                </div>

              {movable && (
                <button type="button" className="btn-secondary w-full justify-center" onClick={moveSelected}>
                  <Move size={16} aria-hidden /> {t(tappedPlacement ? 'binderLayout.moveTo' : 'binderLayout.placeInSlot')}
                </button>
              )}
              {selectedOwnedItem && (
                <button type="button" className="btn-ghost w-full justify-center" onClick={() => editItem(selectedOwnedItem.id)}>
                  <Pencil size={16} /> {t('binderTypes.editCard')}
                </button>
              )}

              <div className={`grid grid-cols-1 gap-2 ${removesByLocation ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}`}>
                <button className="btn-ghost justify-center" onClick={() => {
                  if (isWishlist) {
                    wishlistMutation.mutate({ binderCardId: selectedCard.binder_card_id })
                    return
                  }
                  openWishlistQuantityDialog(selectedCard)
                }}>
                  <Heart size={16} /> {isWishlist ? t('binderTypes.addMissingToWishlist') : t('binderTypes.addToWishlist')}
                </button>
                {!removesByLocation && <button className="btn-ghost justify-center text-brand-red" onClick={() => { removeMutation.mutate({ cardId: selectedCard.id, binderCardId: selectedCard.binder_card_id }); setSelectedCard(null) }}>
                  <Trash2 size={16} /> {t('common.remove')}
                </button>}
                <button className="btn-primary justify-center" onClick={() => setSelectedCard(null)}>{t('binderTypes.done')}</button>
              </div>
            </div>
          )}

          {selectedCardTab === 'equivalents' && (isWishlist || isCollection) && (
                <div className="rounded-xl bg-bg-card/60 p-3 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-text-primary">{t('binderTypes.equivalentPrints')}</p>
                      <p className="text-xs text-text-muted">{isCollection ? t('binderTypes.equivalentPrintsCollectionHelp') : t('binderTypes.equivalentPrintsHelp')}</p>
                    </div>
                    {equivalentPrintsLoading && <span className="text-xs text-text-muted">{t('common.loading')}</span>}
                  </div>

                  {!equivalentPrintsLoading && (equivalentPrintsData?.equivalents || []).length === 0 && (
                    <p className="text-xs text-text-muted">{t('binderTypes.noEquivalentPrints')}</p>
                  )}

                  {(equivalentPrintsData?.equivalents || []).length > 0 && (
                    <div className="space-y-2 pr-1 sm:max-h-80 sm:overflow-y-auto">
                      {equivalentPrintsData.equivalents.map((print) => {
                        const imageUrl = resolveCardImageUrl(print)
                        const ownedItem = print.owned ? ownedItemFor(print.collection_item_id, print.id) : undefined
                        return (
                          <div key={print.collection_item_id || print.id} className={`rounded-lg border p-2 ${print.is_current ? 'border-yellow/40 bg-yellow/5' : 'border-border bg-bg/40'}`}>
                          <div className="flex items-center gap-3">
                            <CollectionCardDisplay
                              variant="compact-artwork"
                              item={{ id: print.collection_item_id, has_scan_photo: print.has_scan_photo, card: print.card }}
                              card={print}
                              image={imageUrl}
                              alt={print.name}
                              variantEffectSource={print.variant}
                            />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-semibold text-text-primary truncate">{print.set_name || print.set_id} #{print.number}</p>
                              <div className="flex items-center gap-2 flex-wrap text-[11px] text-text-muted">
                                {print.lang && <span>{tcgdexLanguageLabel(print.lang)}</span>}
                                {print.rarity && <span>{print.rarity}</span>}
                                <span>{print.price_market > 0 ? formatPrice(print.price_market) : t('binderTypes.noPriceDataShort')}</span>
                                {print.variant && <span>{print.variant}</span>}
                                {print.condition && <span>{print.condition}</span>}
                                <PrintingDetailBadges details={print.printing_details} limit={2} />
                                {print.owned && <span className="text-green font-semibold">{t('binderTypes.owned')} {print.owned_quantity}x</span>}
                                {isCollection && !print.is_current && print.available_quantity < (selectedCard.required_quantity || 1) && <span className="text-yellow font-semibold">{t('binderTypes.alreadyUsed')}</span>}
                                {print.is_current && <span className="text-yellow font-semibold">{t('binderTypes.currentPrint')}</span>}
                              </div>
                            </div>
                            <div className="flex flex-shrink-0 flex-col gap-1 sm:flex-row sm:gap-3">
                            {ownedItem && (
                              <button type="button" className="btn-ghost px-2 py-1 text-xs flex-shrink-0" onClick={() => editItem(ownedItem.id)}>
                                {t('binderTypes.openPrint')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-ghost px-2 py-1 text-xs flex-shrink-0"
                              disabled={print.is_current || switchPrintMutation.isPending || (isCollection && print.available_quantity < (selectedCard.required_quantity || 1))}
                              onClick={() => switchPrintMutation.mutate({ binderCardId: selectedCard.binder_card_id, cardId: print.id, collectionItemId: print.collection_item_id })}
                            >
                              {print.is_current ? t('binderTypes.currentPrint') : t('binderTypes.switchPrint')}
                            </button>
                            </div>
                          </div>
                          {print.owned && <CardLocations compact cardId={print.id} collectionItemId={print.collection_item_id} onNavigate={() => setSelectedCard(null)} />}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
          )}
        </CardDialog>
      )}
    </div>
  )
}
