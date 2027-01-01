import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useRangeSelection } from './useRangeSelection'
import { isCancelled, usePlacedRelease } from './usePlacedRelease'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { getApiErrorMessage, releaseCollectionAssignments, unlinkProductCard, bulkUnlinkProductCards } from '../api/client'
import { invalidateCardState, invalidateCollectionPhotoState, invalidateTcgdexFilterLanguages } from '../utils/queryInvalidation'
import { collectionItemLooseCopies } from '../utils/collectionLoose'

export const removalEntryId = item => item.binder_card_id ?? item.id
const copiesFor = (item, kind, looseOnly = false) => Number(
  looseOnly && kind === 'collection'
    ? collectionItemLooseCopies(item)
    : (kind === 'collection' ? item.quantity : item.required_quantity ?? item.quantity ?? 1),
)
const signature = (items, kind, looseOnly = false) => items
  .map(item => `${removalEntryId(item)}:${copiesFor(item, kind, looseOnly)}`).sort().join('|')

/** Selection and confirmation shared by three separate, explicitly scoped views. */
export function useBulkRemoval({ items, kind, scopeKey, remove, t, blocked = false, looseOnly = false, offerCollectionRemoval = false }) {
  const confirm = useConfirmDialog()
  const withRelease = usePlacedRelease()
  const queryClient = useQueryClient()
  const [selection, setSelection] = useState({ scopeKey, active: false, ids: new Set() })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(null)
  const pending = useRef(false)
  const mounted = useRef(true)
  const latest = useRef(null)
  latest.current = { scopeKey, items, blocked, looseOnly }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const visibleKey = items.map(removalEntryId).join(',')
  const rangeSelection = useRangeSelection({
    items,
    getId: removalEntryId,
    resetKey: `${scopeKey}:${visibleKey}`,
  })
  useEffect(() => {
    setSelection(previous => {
      if (previous.scopeKey !== scopeKey) return { scopeKey, active: false, ids: new Set() }
      const visible = new Set(latest.current.items.map(removalEntryId))
      const ids = new Set([...previous.ids].filter(id => visible.has(id)))
      return ids.size === previous.ids.size ? previous : { ...previous, ids }
    })
    setError(''); setConflict(null)
  }, [scopeKey, visibleKey])
  const active = selection.scopeKey === scopeKey && selection.active
  useEffect(() => { if (!active) rangeSelection.clear() }, [active, rangeSelection.clear])
  const selected = active ? items.filter(item => selection.ids.has(removalEntryId(item))) : []
  const selectedIds = new Set(selected.map(removalEntryId))
  const looseCollection = looseOnly && kind === 'collection'
  const labelKey = key => {
    if (!looseCollection) return key
    if (key === 'selected') return 'selectedLoose'
    if (key === 'removeSelected') return 'deleteFromCollection'
    if (key === 'titleCollection') return 'titleCollectionLoose'
    return key
  }
  const label = (key, values = {}) => Object.entries(values).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    t(`bulkRemoval.${labelKey(key)}`),
  )
  const locked = busy || blocked
  const cancel = () => {
    if (pending.current || blocked) return
    rangeSelection.clear()
    setSelection({ scopeKey, active: false, ids: new Set() }); setError(''); setConflict(null)
  }
  const toggle = (item, event) => {
    if (pending.current || blocked) return
    const id = removalEntryId(item)
    const { targets, selected: nextSelected } = rangeSelection.pick(item, event, selectedIds.has(id))
    if (!targets.length) return
    const targetIds = [...new Set(targets.map(removalEntryId).filter(targetId => targetId != null))]
    if (nextSelected) {
      const additions = targetIds.filter(targetId => !selectedIds.has(targetId))
      if (selectedIds.size + additions.length > 500) { setError(label('limit')); return }
    }
    setSelection(previous => {
      const ids = new Set(previous.ids)
      for (const targetId of targetIds) {
        if (nextSelected) ids.add(targetId)
        else ids.delete(targetId)
      }
      return { scopeKey, active: true, ids }
    })
  }
  const selectVisible = () => {
    if (pending.current || blocked) return
    if (items.length > 500) { setError(label('limit')); return }
    rangeSelection.clear()
    setSelection({ scopeKey, active: true, ids: new Set(items.map(removalEntryId)) })
  }
  const submit = async () => {
    if (pending.current || blocked || !selected.length) return
    pending.current = true; setBusy(true); setError('')
    const selectedSnapshot = selected
    const snapshot = signature(selectedSnapshot, kind, looseOnly)
    const ids = [...selectedIds].sort((a, b) => a - b)
    const binderChoice = kind === 'binder' && offerCollectionRemoval
      && selectedSnapshot.length > 0 && selectedSnapshot.every(item => item.collection_item_id != null)
    const copies = selectedSnapshot.reduce((sum, item) => sum + copiesFor(item, kind, looseOnly), 0)
    const row = (key, value) => ({ label: label(key), value })
    let details = [row('countEntries', selectedSnapshot.length), row('countCopies', copies)]
    let notes = [label('noteListsUnchanged')]
    if (looseCollection) {
      const deleted = selectedSnapshot.filter(item => collectionItemLooseCopies(item) >= (Number(item.quantity) || 0)).length
      const reduced = selectedSnapshot.length - deleted
      details = [row('countLoose', copies), deleted > 0 && row('countDeleted', deleted), reduced > 0 && row('countReduced', reduced)]
      notes = [label('noteFiledStay'), label('noteNoUndo')]
    } else if (kind === 'collection') {
      notes = [label('noteAllCopies'), label('noteReleaseFirst'), label('noteNoUndo')]
    } else if (binderChoice) {
      notes = [label('noteKeepByDefault'), label('noteOtherLists')]
    }
    try {
      const approved = await confirm({
        title: label(`title${kind[0].toUpperCase()}${kind.slice(1)}`),
        details,
        notes,
        confirmLabel: label('removeSelected'),
        destructive: true,
        ...(binderChoice ? { optionLabel: label('alsoDeleteFromCollection'), optionChecked: false } : {}),
      })
      if (!approved || !mounted.current || latest.current.scopeKey !== scopeKey) return
      const current = latest.current.items.filter(item => selectedIds.has(removalEntryId(item)))
      if (latest.current.blocked || signature(current, kind, latest.current.looseOnly) !== snapshot) { setError(label('changed')); return }
      const requestOptions = {}
      if (looseCollection) {
        requestOptions.looseOnly = true
        requestOptions.expectedLoose = Object.fromEntries(
          selectedSnapshot.map(item => [item.id, collectionItemLooseCopies(item)]),
        )
      }
      if (kind === 'binder') requestOptions.removeOwnedCopies = Boolean(binderChoice && approved?.option)
      await withRelease(token => remove(ids, token, requestOptions))
      if (kind === 'collection') invalidateCollectionPhotoState(queryClient)
      else invalidateCardState(queryClient)
      invalidateTcgdexFilterLanguages(queryClient)
      const affected = new Set(['binders', 'binder-cards', 'binder-entry-equivalents', 'binder-print-optimization', 'decks', 'deck', 'deck-allocation', 'deck-picker-collection', 'duplicates'])
      queryClient.invalidateQueries({ predicate: query => affected.has(query.queryKey[0]) })
      if (mounted.current) {
        rangeSelection.clear()
        setSelection(previous => previous.scopeKey === scopeKey ? { scopeKey, active: false, ids: new Set() } : previous)
      }
    } catch (reason) {
      if (!isCancelled(reason) && mounted.current && latest.current.scopeKey === scopeKey) {
        const detail = reason.response?.data?.detail
        if (kind === 'collection' && Array.isArray(detail?.conflicts)) setConflict({ ...detail, itemIds: ids, released: false })
        else setError(getApiErrorMessage(reason, label('failed')))
      }
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const releaseAssignments = async () => {
    if (pending.current || blocked || !conflict || conflict.released) return
    const captured = conflict
    const assignments = captured.conflicts.flatMap(card => card.assignments).map(({ assignment_id, list_id, item_id, quantity }) => ({ assignment_id, list_id, item_id, quantity }))
    if (!assignments.length) return
    pending.current = true; setBusy(true); setError('')
    try {
      const body = captured.resolutions?.find(resolution => resolution.path === '/api/collection/release-assignments')?.body || { item_ids: captured.itemIds, assignments }
      await withRelease(token => releaseCollectionAssignments(body, token))
      invalidateCardState(queryClient)
      queryClient.invalidateQueries({ predicate: query => ['binders', 'binder-cards', 'decks', 'deck', 'deck-allocation', 'deck-picker-collection', 'binder-entry-equivalents', 'binder-print-optimization'].includes(query.queryKey[0]) })
      if (mounted.current && latest.current.scopeKey === scopeKey) setConflict(previous => previous === captured ? { ...captured, released: true } : previous)
    } catch (reason) {
      if (!isCancelled(reason) && mounted.current && latest.current.scopeKey === scopeKey) {
        const detail = reason.response?.data?.detail
        if (Array.isArray(detail?.conflicts)) setConflict({ ...detail, itemIds: captured.itemIds, released: false })
        setError(getApiErrorMessage(reason, label('failed')))
      }
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const unlinkProductLinks = async (links, single = false) => {
    if (pending.current || blocked || !conflict || !links.length) return
    const captured = conflict
    if (links.some(link => !captured.itemIds.includes(link.collection_item_id))) return
    pending.current = true; setBusy(true); setError('')
    try {
      if (single) {
        const link = links[0]
        await unlinkProductCard(link.product_id, link.product_card_id, {
          expected_collection_item_id: link.collection_item_id, expected_active_quantity: link.active_quantity,
        })
      } else await bulkUnlinkProductCards({ links })
      invalidateCardState(queryClient)
      queryClient.invalidateQueries({ predicate: query => ['products', 'products-summary', 'dashboard'].includes(query.queryKey[0]) })
      const removed = new Set(links.map(link => link.product_card_id))
      if (mounted.current && latest.current.scopeKey === scopeKey) setConflict(previous => previous === captured ? {
        ...captured, productsUnlinked: true,
        conflicts: captured.conflicts.map(card => ({
          ...card, products: card.products.filter(source => !removed.has(source.product_card_id)),
        })),
      } : previous)
    } catch (reason) {
      if (mounted.current && latest.current.scopeKey === scopeKey) setError(getApiErrorMessage(reason, label('failed')))
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const unlinkProduct = (itemId, product) => unlinkProductLinks([{
    product_id: product.product_id, product_card_id: product.product_card_id,
    collection_item_id: itemId, active_quantity: product.active_quantity,
  }], true)
  const unlinkProducts = () => unlinkProductLinks(conflict.conflicts.flatMap(card => card.products.map(product => ({
    product_id: product.product_id, product_card_id: product.product_card_id,
    collection_item_id: card.item_id, active_quantity: product.active_quantity,
  }))))
  const closeConflict = () => { if (!pending.current) { setConflict(null); setError('') } }
  const retryRemoval = () => { if (!pending.current) { setConflict(null); submit() } }
  return { active, selectedIds, locked, busy, error, conflict, closeConflict, releaseAssignments, unlinkProduct, unlinkProducts, retryRemoval, toggle, cancel, selectVisible, submit, label,
    count: selected.length, copies: selected.reduce((sum, item) => sum + copiesFor(item, kind, looseOnly), 0),
    enter: () => { if (!pending.current && !blocked) { rangeSelection.clear(); setSelection({ scopeKey, active: true, ids: new Set() }); setError('') } },
  }
}
