import { useMemo, useState } from 'react'
import { Heart, Layers } from 'lucide-react'
import Modal from '../ui/Modal'
import WindowedCardGrid from '../WindowedCardGrid'
import Artwork from './BinderArtwork'
import BinderWishArt from './BinderWishArt'
import BinderWishChoices from './BinderWishChoices'
import BinderWishForm from './BinderWishForm'
import { acceptedCards, binderMessage, wishDetails, wishTitle } from '../../utils/binderLayout'
import { normalizeSearchText, textIncludes } from '../../utils/textSearch'

// One owned collection row in the shape the binder artwork expects.
const collectionEntry = item => ({
  ...item.card,
  card_id: item.card.id,
  collection_item_id: item.id,
  set_name: item.card.set_ref?.name || item.card.set_name,
  variant: item.variant,
  condition: item.condition,
  has_scan_photo: item.has_scan_photo,
})

/**
 * Fills one empty slot: with a copy already waiting in Not placed, or straight
 * from the collection, which adds it to the binder in the same step. A slot can
 * also be left waiting for a wanted card.
 */
export default function BinderFillDialog({ t, destination, trayEntries, items, wish, busy, onPlace, onFill, onWish, onClearWish, onClose }) {
  const [source, setSource] = useState(wish ? 'wanted' : trayEntries.length ? 'tray' : items.length ? 'collection' : 'wanted')
  const [editingWish, setEditingWish] = useState(false)
  const [search, setSearch] = useState('')
  const sources = useMemo(() => ({
    tray: trayEntries.filter(e => !e.unresolved).map(entry => ({ key: `tray-${entry.binder_card_id}`, entry, count: entry.unplaced_quantity })),
    collection: items.filter(({ item }) => item.card).map(({ item, free }) => ({ key: `item-${item.id}`, entry: collectionEntry(item), count: free, item })),
  }), [trayEntries, items])
  const matching = useMemo(() => {
    const query = normalizeSearchText(search)
    const matches = ({ entry }) => !query || [entry.name, entry.set_name, entry.number].some(value => textIncludes(value, query))
    return { tray: sources.tray.filter(matches), collection: sources.collection.filter(matches) }
  }, [sources, search])
  // The server decides which copies satisfy the wish; this only finds them.
  const suggestions = useMemo(() => (wish?.matches || []).map(match => match.binder_card_id
    ? sources.tray.find(({ entry }) => entry.binder_card_id === match.binder_card_id)
    : sources.collection.find(({ item }) => item.id === match.collection_item_id)).filter(Boolean), [wish, sources])
  const wanted = source === 'wanted'
  const shown = wanted ? suggestions : matching[source]
  const ownedSource = trayEntries.length || !items.length ? 'tray' : 'collection'
  const tab = active => `btn-ghost min-h-11 justify-center px-2 text-sm ${active ? 'border-brand-red bg-brand-red/15 text-brand-red' : ''}`
  const option = ({ key, entry, item, count }) => (
    <button key={key} type="button" className="w-full rounded-lg p-1 text-left hover:bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red disabled:opacity-50" data-fill-option disabled={busy} onClick={() => item ? onFill(item) : onPlace(entry)}>
      <span className="pointer-events-none block"><Artwork entry={entry} plain /></span>
      <span className="mt-1 block truncate text-xs font-semibold text-text-primary">{entry.name}{count > 1 && <span className="text-text-secondary"> ×{count}</span>}</span>
      <span className="block truncate text-xs text-text-secondary">{[entry.set_name, entry.number && `#${entry.number}`].filter(Boolean).join(' · ')}</span>
      <span className="block truncate text-xs text-text-secondary">{[entry.variant, entry.condition].filter(Boolean).join(' · ')}</span>
    </button>
  )
  return <Modal isOpen onClose={busy ? undefined : onClose} title={binderMessage(t, 'fillTitle', destination)} size="lg">
    <div className="space-y-3 p-4 sm:p-5">
      {/* Owned cards and wishes are different jobs, so they never share a row of tabs. */}
      <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-bg-card p-1" role="group" aria-label={t('binderLayout.fillMode')}>
        <button type="button" className={tab(!wanted)} aria-pressed={!wanted} onClick={() => wanted && setSource(ownedSource)}><Layers size={16} className="shrink-0" aria-hidden />{t('binderLayout.fillOwned')}</button>
        <button type="button" className={tab(wanted)} aria-pressed={wanted} onClick={() => setSource('wanted')}><Heart size={16} className="shrink-0" aria-hidden />{t(wish ? 'binderLayout.wishCurrent' : 'binderLayout.wishNew')}</button>
      </div>
      {wanted ? wish && !editingWish ? <>
        <div className="flex items-center gap-4">
          <div className="w-24 shrink-0" aria-hidden="true"><BinderWishArt wish={wish} /></div>
          <div className="min-w-0 space-y-1">
            <p className="font-semibold text-text-primary">{wishTitle(t, wish)}</p>
            <p className="text-sm text-text-secondary">{wishDetails(t, wish)}</p>
            <div className="flex flex-wrap gap-2"><button type="button" className="btn-secondary min-h-11 px-3 text-sm" disabled={busy} onClick={() => setEditingWish(true)}>{t('binderLayout.wishEdit')}</button><button type="button" className="btn-ghost min-h-11 px-3 text-sm" disabled={busy} onClick={onClearWish}>{t('binderLayout.wishClear')}</button></div>
          </div>
        </div>
        {wish.alternates?.length > 0 && <BinderWishChoices t={t} cards={acceptedCards(wish)} />}
        {shown.length > 0
          ? <><p className="text-sm font-semibold">{t('binderLayout.wishOwned')}</p><div className="grid grid-cols-3 items-start gap-2 sm:grid-cols-4">{shown.map(option)}</div></>
          : <p className="text-sm text-text-secondary">{t('binderLayout.wishNoMatch')}</p>}
      </> : <BinderWishForm t={t} wish={wish} busy={busy} onSave={onWish} onCancel={wish ? () => setEditingWish(false) : undefined} />
      : <>
      <div className="flex gap-2" role="group" aria-label={t('binderLayout.fillSource')}>
        {['tray', 'collection'].map(value => <button key={value} type="button" className={`${tab(source === value)} flex-1`} aria-pressed={source === value} onClick={() => setSource(value)}>{t(value === 'tray' ? 'binderLayout.notPlaced' : 'binderLayout.fillCollection')} ({matching[value].length})</button>)}
      </div>
      <input type="search" className="input min-h-11 w-full" aria-label={t('binderLayout.fillSearch')} placeholder={t('binderLayout.fillSearch')} value={search} onChange={event => setSearch(event.target.value)} />
      {shown.length === 0
        ? <p className="py-8 text-center text-sm text-text-secondary">{t(sources[source].length ? 'common.noResults' : source === 'tray' ? 'binderLayout.trayEmpty' : 'binderLayout.fillNoFree')}</p>
        : <WindowedCardGrid key={source} measureRows className="grid grid-cols-3 items-start gap-2 sm:grid-cols-4" label={t('binderLayout.fillSource')} items={shown} getKey={option => option.key} renderItem={option} />}
      </>}
    </div>
  </Modal>
}
