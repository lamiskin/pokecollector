import { useMemo, useState } from 'react'
import { Heart, Layers, ZoomIn } from 'lucide-react'
import { useSettings } from '../../contexts/SettingsContext'
import Modal from '../ui/Modal'
import ImageZoomOverlay from '../ImageZoomOverlay'
import WindowedCardGrid from '../WindowedCardGrid'
import Artwork from './BinderArtwork'
import BinderWishArt from './BinderWishArt'
import BinderWishChoices from './BinderWishChoices'
import BinderWishForm from './BinderWishForm'
import { acceptedCards, binderMessage, isOpenWish, wishCondition, wishTitle } from '../../utils/binderLayout'
import { hasCatalogueImage, resolveCardImageUrl } from '../../utils/imageUrl'
import { getEffectiveCardPrice } from '../../utils/prices'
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

/** What a slot waits for, with a picture that opens full size. */
function WantedCard({ t, wish, onZoom, children }) {
  const { formatPrice, pricePrimaryField } = useSettings()
  // Set, number and price belong to one card, not to a wish several would settle.
  const exact = !isOpenWish(wish)
  const price = exact ? getEffectiveCardPrice(wish, wish.variant, pricePrimaryField) : null
  const facts = [
    exact && ['common.set', [wish.set_name, wish.number && `#${wish.number}`].filter(Boolean).join(' · ')],
    exact && ['common.rarity', wish.rarity],
    exact && ['sets.releaseDate', wish.release_date],
    exact && ['common.price', price > 0 && formatPrice(price)],
    ['binderLayout.wishFinish', wish.variant || t('binderLayout.wishAnyFinish')],
    ['binderLayout.wishCondition', wishCondition(t, wish)],
  ].filter(fact => fact && fact[1])
  const art = <span className="block" aria-hidden="true"><BinderWishArt wish={wish} /></span>
  return <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start" data-wanted-card>
    <div className="w-44 shrink-0 sm:w-52">
      {!wish.dex_id && hasCatalogueImage(wish) ? <button type="button" className="relative block w-full cursor-zoom-in rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red" aria-label={`${t('card.zoomImage')} — ${wish.name}`} onClick={onZoom}>
        <span className="pointer-events-none block">{art}</span>
        <span className="pointer-events-none absolute right-2 top-2 z-20 grid h-7 w-7 place-items-center rounded-full border border-white/15 bg-black/75 text-white shadow-lg" aria-hidden="true"><ZoomIn size={14} /></span>
      </button> : art}
    </div>
    <div className="w-full min-w-0 flex-1 space-y-3">
      <p className="text-lg font-semibold text-text-primary">{wishTitle(t, wish)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        {facts.map(([label, value]) => <div key={label} className="contents"><dt className="text-text-secondary">{t(label)}</dt><dd className="min-w-0 break-words text-text-primary">{value}</dd></div>)}
      </dl>
      {children}
    </div>
  </div>
}

/**
 * Fills one empty slot: with a copy already waiting in Not placed, or straight
 * from the collection, which adds it to the binder in the same step. A slot can
 * also be left waiting for a wanted card.
 */
export default function BinderFillDialog({ t, destination, trayEntries, items, wish, busy, onPlace, onFill, onWish, onClearWish, onClose }) {
  const [source, setSource] = useState(wish ? 'wanted' : trayEntries.length ? 'tray' : items.length ? 'collection' : 'wanted')
  const [editingWish, setEditingWish] = useState(false)
  const [zoomed, setZoomed] = useState(false)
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
  // Escape can arrive before focus has moved to the enlarged picture.
  const close = zoomed ? () => setZoomed(false) : onClose
  return <><Modal isOpen isObscured={zoomed} onClose={busy ? undefined : close} title={binderMessage(t, 'fillTitle', destination)} size="lg">
    <div className="space-y-3 p-4 sm:p-5">
      {/* Owned cards and wishes are different jobs, so they never share a row of tabs. */}
      <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-bg-card p-1" role="group" aria-label={t('binderLayout.fillMode')}>
        <button type="button" className={tab(!wanted)} aria-pressed={!wanted} onClick={() => wanted && setSource(ownedSource)}><Layers size={16} className="shrink-0" aria-hidden />{t('binderLayout.fillOwned')}</button>
        <button type="button" className={tab(wanted)} aria-pressed={wanted} onClick={() => setSource('wanted')}><Heart size={16} className="shrink-0" aria-hidden />{t(wish ? 'binderLayout.wishCurrent' : 'binderLayout.wishNew')}</button>
      </div>
      {wanted ? wish && !editingWish ? <>
        <WantedCard t={t} wish={wish} onZoom={() => setZoomed(true)}>
          <div className="flex flex-wrap gap-2"><button type="button" className="btn-secondary min-h-11 px-3 text-sm" disabled={busy} onClick={() => setEditingWish(true)}>{t('binderLayout.wishEdit')}</button><button type="button" className="btn-ghost min-h-11 px-3 text-sm" disabled={busy} onClick={onClearWish}>{t('binderLayout.wishClear')}</button></div>
        </WantedCard>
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
  {zoomed && wish && <ImageZoomOverlay src={resolveCardImageUrl(wish, 'large')} alt={wish.name} onClose={() => setZoomed(false)} />}
  </>
}
