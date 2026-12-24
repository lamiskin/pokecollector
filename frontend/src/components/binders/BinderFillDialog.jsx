import { useMemo, useState } from 'react'
import Modal from '../ui/Modal'
import WindowedCardGrid from '../WindowedCardGrid'
import Artwork from './BinderArtwork'
import { binderMessage } from '../../utils/binderLayout'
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
 * from the collection, which adds it to the binder in the same step.
 */
export default function BinderFillDialog({ t, destination, trayEntries, items, busy, onPlace, onFill, onClose }) {
  const [source, setSource] = useState(trayEntries.length ? 'tray' : 'collection')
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
  const shown = matching[source]
  return <Modal isOpen onClose={busy ? undefined : onClose} title={binderMessage(t, 'fillTitle', destination)} size="lg">
    <div className="space-y-3 p-4 sm:p-5">
      <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-bg-card p-1" role="group" aria-label={t('binderLayout.fillSource')}>
        {['tray', 'collection'].map(value => <button key={value} type="button" className={`btn-ghost min-h-11 justify-center px-2 text-sm ${source === value ? 'border-brand-red bg-brand-red/15 text-brand-red' : ''}`} aria-pressed={source === value} onClick={() => setSource(value)}>{t(value === 'tray' ? 'binderLayout.notPlaced' : 'binderLayout.fillCollection')} ({matching[value].length})</button>)}
      </div>
      <input type="search" className="input min-h-11 w-full" aria-label={t('binderLayout.fillSearch')} placeholder={t('binderLayout.fillSearch')} value={search} onChange={event => setSearch(event.target.value)} />
      {shown.length === 0
        ? <p className="py-8 text-center text-sm text-text-secondary">{t(sources[source].length ? 'common.noResults' : source === 'tray' ? 'binderLayout.trayEmpty' : 'binderLayout.fillNoFree')}</p>
        : <WindowedCardGrid key={source} measureRows className="grid grid-cols-3 items-start gap-2 sm:grid-cols-4" label={t('binderLayout.fillSource')} items={shown} getKey={option => option.key} renderItem={({ entry, item, count }) => (
          <button type="button" className="w-full rounded-lg p-1 text-left hover:bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red disabled:opacity-50" data-fill-option disabled={busy} onClick={() => item ? onFill(item) : onPlace(entry)}>
            <span className="pointer-events-none block"><Artwork entry={entry} plain /></span>
            <span className="mt-1 block truncate text-xs font-semibold text-text-primary">{entry.name}{count > 1 && <span className="text-text-secondary"> ×{count}</span>}</span>
            <span className="block truncate text-xs text-text-secondary">{[entry.set_name, entry.number && `#${entry.number}`].filter(Boolean).join(' · ')}</span>
            <span className="block truncate text-xs text-text-secondary">{[entry.variant, entry.condition].filter(Boolean).join(' · ')}</span>
          </button>
        )} />}
    </div>
  </Modal>
}
