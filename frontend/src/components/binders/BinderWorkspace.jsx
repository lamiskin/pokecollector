import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useSearchParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ArrowLeft, ArrowRight, Check, ChevronDown, GripVertical, Heart, Layers, LayoutGrid, MousePointerClick, Move, Pencil, Plus, SearchX, Trash2, Undo2, X } from 'lucide-react'
import Modal from '../ui/Modal'
import ConfirmDialog from '../ui/ConfirmDialog'
import Artwork from './BinderArtwork'
import ImageZoomOverlay from '../ImageZoomOverlay'
import BinderFillDialog from './BinderFillDialog'
import BinderMiniGrid from './BinderMiniGrid'
import BinderRemoveDialog from './BinderRemoveDialog'
import BinderWishArt from './BinderWishArt'
import { binderLocationHref, binderMessage, fittedPageWidth, nextEmptySlot, nextTrayEntry, resolveBinderTarget, visibleBinderPages, wishDetails, wishTitle } from '../../utils/binderLayout'
import { resolveCardImageUrl } from '../../utils/imageUrl'
import { showsOwnPhoto, useCollectionPhotoUrl } from '../CollectionCardImage'
import { useSettings } from '../../contexts/SettingsContext'
import { SORT_SECTION_COLORS, sortSectionLabel } from '../../utils/sortSections'
import './binder-layout.css'

function fillText(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function SectionLabel({ t, section, onOpenSections }) {
  const color = SORT_SECTION_COLORS[section] || '#9e9e9e'
  const name = sortSectionLabel(t, section) || section
  const style = { borderColor: color, backgroundColor: `${color}1f` }
  const content = <>
    <span className="binder-section-label-dot h-[7px] w-[7px] flex-none rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
    <span className="binder-section-label-text min-w-0 truncate">{name}</span>
  </>
  if (onOpenSections) {
    return (
      <button
        type="button"
        className="binder-section-label relative inline-flex min-w-0 max-w-[60%] cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-text-primary"
        style={style}
        aria-label={fillText(t('sortCards.binderPages.changeLabel'), { section: name })}
        onClick={onOpenSections}
      >
        <span className="absolute left-0 right-0 top-1/2 h-11 -translate-y-1/2" aria-hidden="true" />
        {content}
      </button>
    )
  }
  return (
    <span
      className="binder-section-label inline-flex min-w-0 max-w-[60%] items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-text-primary"
      style={style}
    >
      {content}
    </span>
  )
}

// Keyboard movement inside the destination grid mirrors the pockets themselves,
// so a chooser opened from the keyboard never needs the mouse.
function gridKeyMove(event, slot, columns, count, container) {
  const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns, Home: 1 - slot, End: count - slot }
  if (!(event.key in offsets)) return
  event.preventDefault()
  container?.querySelector(`[data-slot-target="${Math.max(1, Math.min(count, slot + offsets[event.key]))}"]`)?.focus()
}

// The bar is the only surface that acts on a selection, so removal lives here
// rather than in a drop target: dropping onto Not placed already means "keep
// this copy in the binder, just unplaced". Removal is therefore always an
// explicit, named action, and the dialog behind it names the copy again.
export function BinderSelectionBar({ t, selected, readOnly = false, busy, trayInset = 0, frame, inline = false, onMove, onPlaceNext, onReturn, onEdit, onRemove, onCancel }) {
  if (!selected || readOnly) return null
  return <div className={inline ? 'flex min-w-0 flex-[4] items-center whitespace-nowrap gap-2 rounded-xl border border-border bg-bg-elevated p-1 pl-3' : 'binder-selection flex flex-wrap items-center gap-2 rounded-xl border border-border bg-bg-elevated p-3 shadow-xl sm:gap-3'} role="region" aria-label={t('binderLayout.selection')} style={inline ? undefined : { '--binder-bar-left': `${frame.left + 12}px`, '--binder-bar-right': `${frame.right + 12 + trayInset}px` }}>
    {!inline && <div className="binder-selection-art hidden sm:block" aria-hidden="true"><Artwork entry={selected.entry} /></div>}
    <p className={inline ? 'min-w-24 flex-1 truncate text-sm font-semibold' : 'min-w-32 flex-1 text-sm font-semibold'} title={inline ? selected.entry.name : undefined}>{binderMessage(t, 'selected', { name: selected.entry.name })}</p>
    <button className="btn-ghost min-h-11 min-w-11 justify-center px-0" title={t('common.cancel')} disabled={busy} onClick={onCancel}><X size={16} aria-hidden /><span className="sr-only">{t('common.cancel')}</span></button>
    {/* No order utilities anywhere in the bar: the phone layout wraps this
        group onto its own rows and the desktop layout keeps it inline, so the
        DOM sequence (Move → Return → Remove) is the rendered sequence at every
        width and Tab never jumps against the eye. */}
    <div className="grid w-full shrink-0 grid-cols-2 gap-2 sm:flex sm:w-auto">
      <button data-move-selection className="btn-primary min-h-11 w-full sm:w-auto" disabled={busy} onClick={onMove}>{t('binderLayout.moveTo')}</button>
      {selected.placement_id && <button className="btn-secondary min-h-11 w-full sm:w-auto" disabled={busy} onClick={onReturn}>{t('binderLayout.returnToTray')}</button>}
      {!selected.placement_id && onPlaceNext && <button data-place-next className="btn-secondary min-h-11 w-full sm:w-auto" disabled={busy} onClick={onPlaceNext}>{t('binderLayout.placeNextEmpty')}</button>}
      {onEdit && <button className="btn-ghost min-h-11 w-full sm:w-11 sm:justify-center sm:px-0" title={t('binderLayout.editCard')} disabled={busy} onClick={onEdit}><Pencil size={16} aria-hidden /><span className="sm:sr-only">{t('binderLayout.editCard')}</span></button>}
      {onRemove && <button data-remove-selection className={`btn-ghost ${onEdit ? '' : 'col-span-2'} min-h-11 w-full border-brand-red/30 text-brand-red hover:bg-brand-red/10 sm:col-auto sm:w-auto`} disabled={busy} onClick={onRemove}><Trash2 size={16} aria-hidden />{t('binderLayout.remove')}</button>}
    </div>
  </div>
}

export function BinderPage({ number, layout, wishes = [], placements, entries, selected, highlight, dragTarget, saved, dragging, arranging, canFill = false, busy, readOnly, filter, section, onOpenSections, onActivate, onDragStart, onDragEnd, onPointerDragStart, onDragTarget, onDrop, t }) {
  const pageRef = useRef(null)
  const slots = Array.from({ length: layout.rows * layout.columns }, (_, i) => i + 1)
  const occupied = new Map(placements.filter(p => p.page === number).map(p => [p.slot, p]))
  const keyMove = (event, slot) => {
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -layout.columns, ArrowDown: layout.columns, Home: 1 - slot, End: slots.length - slot }
    if (!(event.key in offsets)) return
    event.preventDefault()
    pageRef.current?.querySelector(`[data-slot="${Math.max(1, Math.min(slots.length, slot + offsets[event.key]))}"]`)?.focus()
  }
  return <section className="binder-page min-w-0" aria-label={binderMessage(t, 'page', { page: number })}>
    <div className="binder-page-head">
      <h3 className="binder-page-title">{binderMessage(t, 'page', { page: number })}</h3>
      {section && <SectionLabel t={t} section={section} onOpenSections={onOpenSections} />}
      <span className="binder-page-count">{occupied.size} / {slots.length}</span>
    </div>
    <div className="binder-page-meter" aria-hidden="true"><span style={{ width: `${slots.length ? (occupied.size / slots.length) * 100 : 0}%` }} /></div>
    <ol ref={pageRef} className="mt-2 grid gap-2" style={{ gridTemplateColumns: `repeat(${layout.columns}, minmax(0,1fr))` }}>
      {slots.map(slot => {
        const placement = occupied.get(slot)
        const wish = placement ? null : wishes.find(w => w.page === number && w.slot === slot)
        const owned = wish?.matches?.length > 0
        const entry = entries.find(e => e.binder_card_id === placement?.binder_card_id)
        const isSelected = placement && selected?.placement_id === placement.id
        const isHighlight = (highlight?.page === number && highlight?.slot === slot) || (dragTarget?.page === number && dragTarget?.slot === slot)
        const isSaved = saved?.page === number && saved?.slot === slot
        const matches = filter && entry?.name?.toLocaleLowerCase().includes(filter.toLocaleLowerCase())
        const name = `${binderMessage(t, 'location', { page: number, slot })} · ${entry ? [entry.name, entry.variant, entry.condition].filter(Boolean).join(' · ') : wish ? `${t('binderLayout.wanted')}: ${wishTitle(t, wish)} · ${wishDetails(t, wish)}${owned ? ` · ${t('binderLayout.wishOwnedBadge')}` : ''}` : t('binderLayout.emptySlot')}${!entry && !wish && canFill && !arranging ? ` · ${t('binderLayout.addToSlot')}` : ''}`
        // An empty pocket is a control only where it can be filled, so never on
        // the public page: a button that does nothing reads as a broken card.
        // While arranging, every pocket is a destination.
        const actionable = arranging || canFill || Boolean(entry)
        // In arrange mode the whole copy is the mouse drag source; the grip stays
        // as the visible affordance and as the touch handle (touch-action: none),
        // so a finger can still scroll the page over the card body.
        const grabbable = !readOnly && arranging && Boolean(placement)
        const isDragging = Boolean(grabbable && dragging?.placement_id === placement.id)
        return <li key={slot} className={`binder-pocket relative ${entry ? '' : 'binder-pocket-empty'} ${wish ? 'binder-pocket-wanted' : ''} ${isSelected ? 'binder-pocket-selected' : ''} ${isDragging ? 'binder-pocket-dragging' : ''} ${isHighlight || matches ? 'binder-pocket-highlight' : ''} ${isSaved ? 'binder-pocket-saved' : ''}`}>
          <div className="pointer-events-none" aria-hidden="true">{entry ? <Artwork entry={entry} readOnly={readOnly} /> : wish ? <><div className="binder-wish-art"><BinderWishArt wish={wish} /></div><span className={`binder-wish-badge ${owned ? 'binder-wish-badge-owned' : ''}`}><Heart size={12} fill="currentColor" />{owned && <span>{t('binderLayout.wishOwnedBadge')}</span>}</span>{(wish.alternates?.length > 0 || (wish.card_id && wish.rule)) && <span className="binder-wish-badge binder-wish-count"><Layers size={12} />{wish.alternates?.length > 0 && wish.alternates.length + 1}</span>}</> : <span className="binder-empty">{canFill && !arranging && <Plus size={20} className="binder-empty-add" />}</span>}</div>
          {actionable ? <button type="button" data-slot={slot} data-page={number} data-placement={placement?.id} className={`binder-pocket-action ${grabbable ? 'binder-pocket-grab' : ''}`} aria-label={name} aria-pressed={arranging ? Boolean(isSelected) : undefined} disabled={busy} draggable={(grabbable && !busy) || undefined} onClick={() => onActivate({ page: number, slot, placement, entry })} onKeyDown={event => keyMove(event, slot)} onDragStart={grabbable ? event => onDragStart(event, { placement_id: placement.id, binder_card_id: placement.binder_card_id, entry }) : undefined} onDragEnd={grabbable ? onDragEnd : undefined} onDragOver={event => { if (arranging && selected) { event.preventDefault(); onDragTarget?.({ page: number, slot }) } }} onDragLeave={() => onDragTarget?.(null)} onDrop={event => { event.preventDefault(); onDrop(number, slot) }} /> : <span className="sr-only">{name}</span>}
          <span className="binder-slot-number" aria-hidden="true">{slot}</span>
          {arranging && placement && <button type="button" draggable={!busy} className="binder-drag-handle" aria-label={`${t('binderLayout.drag')} ${entry?.name || ''}`} title={t('binderLayout.dragHint')} onDragStart={event => onDragStart(event, { placement_id: placement.id, binder_card_id: placement.binder_card_id, entry })} onDragEnd={onDragEnd} onPointerDown={event => onPointerDragStart(event, { placement_id: placement.id, binder_card_id: placement.binder_card_id, entry })}><GripVertical size={15} aria-hidden /></button>}
        </li>
      })}
    </ol>
  </section>
}

// The chooser answers "which pocket?" spatially instead of asking the owner to
// translate "slot 7" into a position on a page.
function DestinationGrid({ t, page, layout, wishes, placements, entries, selected, value, onChange, busy, readOnly }) {
  const gridRef = useRef(null)
  const slots = Array.from({ length: layout.rows * layout.columns }, (_, i) => i + 1)
  const occupied = new Map(placements.filter(p => p.page === page).map(p => [p.slot, p]))
  const options = slots.map(slot => {
    const placement = occupied.get(slot)
    const entry = entries.find(e => e.binder_card_id === placement?.binder_card_id)
    const current = Boolean(placement && selected?.placement_id && placement.id === selected.placement_id)
    const wish = placement ? null : wishes.find(w => w.page === page && w.slot === slot)
    return { slot, entry, current, wish, label: `${binderMessage(t, 'location', { page, slot })} · ${entry ? entry.name : wish ? `${t('binderLayout.wanted')}: ${wishTitle(t, wish)}` : t('binderLayout.emptySlot')}${current ? ` · ${t('binderLayout.currentSlot')}` : ''}` }
  })
  const choose = option => { if (busy || option.current) return; onChange(option.slot) }
  return <div ref={gridRef} role="group" aria-label={t('binderLayout.slot')} className="binder-slot-grid grid gap-2" style={{ gridTemplateColumns: `repeat(${layout.columns}, minmax(0,1fr))` }}>
    {options.map(option => {
      const chosen = value === option.slot && !option.current
      return <button
        key={option.slot}
        type="button"
        data-slot-target={option.slot}
        aria-label={option.label}
        aria-pressed={chosen}
        aria-disabled={busy || option.current || undefined}
        className={`binder-slot-option ${option.entry ? '' : 'binder-slot-option-empty'} ${chosen ? 'binder-slot-option-chosen' : ''} ${option.current ? 'binder-slot-option-current' : ''}`}
        onClick={() => choose(option)}
        onKeyDown={event => gridKeyMove(event, option.slot, layout.columns, slots.length, gridRef.current)}
      >
        <span className="binder-slot-art" aria-hidden="true">{option.entry ? <Artwork entry={option.entry} readOnly={readOnly} /> : option.wish ? <span className="binder-wish-art block"><BinderWishArt wish={option.wish} /></span> : <span className="binder-empty" />}</span>
        <span className="binder-slot-number" aria-hidden="true">{option.slot}</span>
        {option.entry && <span className="binder-slot-name" aria-hidden="true">{option.entry.name}</span>}
        {chosen && <span className="binder-slot-check" aria-hidden="true"><Check size={13} /></span>}
        {option.current && <span className="binder-slot-tag">{t('binderLayout.currentSlot')}</span>}
      </button>
    })}
  </div>
}

const EMPTY_SECTIONS = new Map()
const TRAY_LARGE_KEY = 'pokecollector.binderTray.largeImages'
const FIT_KEY = 'pokecollector.binder.fit'
const TOAST_ID = 'binder-layout'
const TRAY_GAP = 16
// From here the view and arrange controls share the row above, and the
// selection fits beside the page navigation.
const WIDE = 1100

// The thumbnail's own source is the small scan, so the viewer resolves the
// large one itself, keeping the owner's photo where the thumbnail prefers it.
function TrayZoom({ entry, readOnly, onClose }) {
  const { settings } = useSettings()
  const card = { ...entry, id: entry.card_id }
  const item = { id: entry.collection_item_id, card, has_scan_photo: entry.has_scan_photo }
  const own = !readOnly && showsOwnPhoto(item, card, settings.prefer_own_card_photos === 'true')
  const photo = useCollectionPhotoUrl(own ? item : null)
  return <ImageZoomOverlay src={(own && photo) || resolveCardImageUrl(card, 'large')} alt={entry.name} onClose={onClose} />
}

export default function BinderWorkspace({ snapshot, readOnly = false, binderId, handle, onOpen, onEdit, onMove, onUndo, onRemove, onFill, onWish, onClearWish, wishlistOffer, fillItems = [], moveRequest, onMoveRequestDone, controlsSlot, t, accent, pageSections = EMPTY_SECTIONS, onOpenSections }) {
  const [params, setParams] = useSearchParams()
  const [page, setPage] = useState(() => Number(params.get('page')) || 1)
  const [arranging, setArranging] = useState(false)
  const [selected, setSelected] = useState(null)
  const [trayOpen, setTrayOpen] = useState(Boolean(params.get('tray')))
  const [trayFilter, setTrayFilter] = useState('')
  const [filter, setFilter] = useState('')
  const [overview, setOverview] = useState(false)
  const [chooser, setChooser] = useState(false)
  const [destinationPage, setDestinationPage] = useState(1)
  const [destinationSlot, setDestinationSlot] = useState(null)
  const [confirmation, setConfirmation] = useState(null)
  const [filling, setFilling] = useState(null)
  const [removing, setRemoving] = useState(false)
  const [removeStep, setRemoveStep] = useState('choose')
  const [removePending, setRemovePending] = useState(null)
  const [removeError, setRemoveError] = useState('')
  const [removeStale, setRemoveStale] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [width, setWidth] = useState(0)
  const [frame, setFrame] = useState({ left: 0, right: 0 })
  const [room, setRoom] = useState(0)
  const [below, setBelow] = useState(0)
  const [fit, setFit] = useState(() => globalThis.localStorage?.getItem(FIT_KEY) === 'width' ? 'width' : 'page')
  const [dwell, setDwell] = useState(null)
  const [pointerTarget, setPointerTarget] = useState(null)
  const [savedPocket, setSavedPocket] = useState(null)
  const [dragging, setDragging] = useState(null)
  const [dragGhost, setDragGhost] = useState(null)
  const [dragOver, setDragOver] = useState(null)
  const [trayDrag, setTrayDrag] = useState(false)
  const [direction, setDirection] = useState(1)
  const root = useRef(null)
  const spreadRef = useRef(null)
  const arrangeRef = useRef(null)
  const refocusBar = useRef(false)
  const dragSource = useRef(null)
  const dragOrigin = useRef(null)
  const pointerDrag = useRef(null)
  const handlers = useRef({})
  const [largeImages, setLargeImages] = useState(() => globalThis.localStorage?.getItem(TRAY_LARGE_KEY) === '1')
  const [zoom, setZoom] = useState(null)
  const chooseLargeImages = large => {
    setLargeImages(large)
    globalThis.localStorage?.setItem(TRAY_LARGE_KEY, large ? '1' : '0')
  }
  const dwellTimer = useRef(null)
  const dwellLatched = useRef(false)
  const savedTimer = useRef(null)
  const query = params.toString()
  const target = useMemo(() => resolveBinderTarget(snapshot, new URLSearchParams(query)), [snapshot, query])
  const { layout, placements = [], entries = [], wishes = [] } = snapshot
  const requestedPage = target?.kind === 'slot' ? target.placement.page : page
  // Fit page sizes pages by the window's height, so the whole spread is on
  // screen; spare width goes to the tray. Phones always use the full width.
  const canFit = width >= 700
  const fitting = canFit && fit === 'page' && room > 0
  const wide = width >= WIDE
  // A fixed selection bar covers the bottom edge, so arranging reserves it. On
  // a wide workspace the bar sits in the toolbar and the pages keep their size.
  const fitHeight = Math.max(0, room - (arranging && !wide ? 92 : 16))
  const pageWidth = fitting ? fittedPageWidth(fitHeight, layout) : 0
  // False in a window so short that pages stop shrinking and scroll instead.
  const onScreen = fitting && pageWidth > fittedPageWidth(0, layout)
  const inlineBar = wide && onScreen
  // Fitted pages can be narrower than these readable minimums, so they pair up
  // and make room for the side tray sooner.
  const pairWidth = Math.min(layout.columns === 4 ? 1000 : 800, fitting ? pageWidth * 2 + 12 : Infinity)
  const sideTray = width >= Math.min(layout.columns === 4 ? 1320 : 1120, pairWidth + 280 + TRAY_GAP)
  const spread = width - (sideTray ? 280 + TRAY_GAP : 0) >= pairWidth
  const spreadOf = pageSize => spread ? pageSize * 2 + 12 : pageSize
  const spreadWidth = spreadOf(pageWidth)
  // Fit page gives the tray all the spare width. Fit width gives it at most half,
  // so its pages always end up larger than fitted ones.
  const spare = width - TRAY_GAP - 280 - spreadOf(fitting ? pageWidth : fittedPageWidth(Math.max(0, room - 16), layout))
  const trayWidth = !sideTray ? 280 : Math.round(280 + Math.max(0, Math.min(140, fitting ? spare : Math.min(spare / 2, width * .22 - 280))))
  // The fitted tray ends with the pages and scrolls its own list.
  const fitTray = fitting && sideTray
  const pages = visibleBinderPages(requestedPage, layout.page_count, spread, layout.first_page_single)
  const currentPage = visibleBinderPages(requestedPage, layout.page_count, false)[0]
  const pageOptions = Array.from({ length: layout.page_count }, (_, index) => index + 1)
  const pageSlotCount = layout.rows * layout.columns
  const trayEntries = entries.filter(e => e.unplaced_quantity > 0)
  // The Wishlist page links to a wanted slot, which has no copy to identify it.
  const highlighted = target?.kind === 'slot' ? target.placement
    : target ? null : wishes.find(w => w.page === Number(params.get('page')) && w.slot === Number(params.get('slot'))) || null
  const entryById = useMemo(() => new Map(entries.map(e => [e.binder_card_id, e])), [entries])
  // Slots waiting for a wanted card are not offered as free space.
  const taken = [...placements, ...wishes]
  const emptySlot = nextEmptySlot(layout, taken, pages[0])
  const freeOn = number => pageSlotCount - taken.filter(p => p.page === number).length
  const matchesTray = entry => [entry.name, entry.set_name, entry.number].some(value => String(value || '').toLocaleLowerCase().includes(trayFilter.trim().toLocaleLowerCase()))
  const canEdit = entry => Boolean(!readOnly && onEdit && entry?.collection_item_id)
  const matchingPlacements = filter ? placements.filter(p => entries.find(e => e.binder_card_id === p.binder_card_id)?.name?.toLocaleLowerCase().includes(filter.toLocaleLowerCase())) : []
  // The selection stores copy identity, not coordinates, so the dialog resolves
  // the pocket from the current snapshot to show where this copy sits now.
  const selectedPlacement = selected?.placement_id ? placements.find(p => p.id === selected.placement_id) : null
  const selectedLocation = selectedPlacement ? binderMessage(t, 'location', { page: selectedPlacement.page, slot: selectedPlacement.slot }) : t('binderLayout.notPlaced')

  useEffect(() => {
    if (!root.current) return undefined
    // The selection bar is fixed because an ancestor's overflow makes sticky
    // inert, so it also needs the workspace's own insets: the shell padding and
    // the side tray change the space the bar may occupy.
    const measure = () => {
      const rect = root.current?.getBoundingClientRect()
      if (!rect) return
      setWidth(rect.width)
      const next = { left: rect.left, right: window.innerWidth - rect.right }
      setFrame(previous => previous.left === next.left && previous.right === next.right ? previous : next)
      // Height left under the controls with the page scrolled to the top.
      const top = spreadRef.current?.getBoundingClientRect().top
      if (top != null) setRoom(Math.round(window.innerHeight - top - window.scrollY))
      let padding = 0
      for (let node = root.current.parentElement; node; node = node.parentElement) padding += parseFloat(getComputedStyle(node).paddingBottom) || 0
      setBelow(padding)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(root.current)
    // Content above the workspace can move it without resizing it.
    observer.observe(document.body)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [])

  // Fetch the neighbouring pages' pictures early, so turning a page shows cards
  // rather than blanks.
  const nearby = [pages[0] - 2, pages[0] - 1, pages.at(-1) + 1, pages.at(-1) + 2].join()
  useEffect(() => {
    const wanted = nearby.split(',').map(Number)
    for (const placement of placements) {
      const entry = wanted.includes(placement.page) && entryById.get(placement.binder_card_id)
      const source = entry && resolveCardImageUrl({ ...entry, id: entry.card_id }, 'small')
      if (source) new Image().src = source
    }
  }, [nearby, placements, entryById])

  useEffect(() => {
    if (target?.kind === 'tray') setTrayOpen(true)
  }, [target])

  useEffect(() => {
    if (!target) return undefined
    if (target.kind === 'tray' && !trayOpen && !sideTray) return undefined
    const timer = requestAnimationFrame(() => {
      const selector = target.kind === 'slot' ? `[data-placement="${target.placement.id}"]` : target.kind === 'tray' ? `[data-tray-member="${target.entry.binder_card_id}"]` : '[data-target-notice]'
      root.current?.querySelector(selector)?.focus()
    })
    return () => cancelAnimationFrame(timer)
  }, [target, spread, trayOpen, sideTray])

  useEffect(() => {
    if (!selected) return undefined
    const cancel = event => { if (event.key === 'Escape' && !chooser && !confirmation && !removing && !busy) { setSelected(null); endDrag() } }
    document.addEventListener('keydown', cancel)
    return () => document.removeEventListener('keydown', cancel)
  }, [selected, chooser, confirmation, removing, busy])
  useEffect(() => () => clearTimeout(dwellTimer.current), [])
  useEffect(() => () => clearTimeout(savedTimer.current), [])
  useEffect(() => () => toast.dismiss(TOAST_ID), [])
  // The button is disabled while saving, so it can only take focus back after.
  useEffect(() => {
    if (busy || !refocusBar.current) return
    refocusBar.current = false
    root.current?.querySelector('[data-place-next]')?.focus()
  }, [busy, selected])
  useEffect(() => { handlers.current = { place, endDrag, undo, dwellOver, cancelDwell } })
  useEffect(() => {
    const destinationAt = (x, y) => {
      const element = document.elementFromPoint(x, y)
      if (element?.closest?.('[data-tray-drop]')) return { tray: true }
      // The whole pocket counts, including another card's grip lying over it.
      const slot = element?.closest?.('.binder-pocket')?.querySelector('[data-slot]')
      return slot ? { page: Number(slot.dataset.page), slot: Number(slot.dataset.slot) } : null
    }
    const move = event => {
      const drag = pointerDrag.current
      if (!drag || event.pointerId !== drag.pointerId) return
      if (!drag.moved) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return
        drag.moved = true
      }
      setPointerTarget(destinationAt(event.clientX, event.clientY))
      const arrow = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('[data-turn]')
      if (arrow && !arrow.disabled) handlers.current.dwellOver(event, arrow.dataset.turn, Number(arrow.dataset.turnTo))
      else handlers.current.cancelDwell()
      updateGhostAt(event.clientX, event.clientY)
    }
    const finish = event => {
      const drag = pointerDrag.current
      if (!drag || event.pointerId !== drag.pointerId) return
      pointerDrag.current = null
      setPointerTarget(null)
      if (drag.moved) {
        const destination = destinationAt(event.clientX, event.clientY)
        if (destination) handlers.current.place(destination, drag.source)
      }
      handlers.current.endDrag()
    }
    // Chromium also cancels the pointer when a native HTML5 drag takes over,
    // so only a pointer drag of our own may end here.
    const cancel = () => {
      if (!pointerDrag.current) return
      pointerDrag.current = null
      setPointerTarget(null)
      handlers.current.endDrag()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', cancel)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', cancel)
    }
  }, [])

  const navigatePage = next => {
    const value = Math.max(1, Math.min(layout.page_count, next))
    setDirection(value < currentPage ? -1 : 1)
    setPage(value)
    const nextParams = new URLSearchParams(params)
    ;['placement', 'member', 'card', 'slot', 'tray'].forEach(key => nextParams.delete(key))
    nextParams.set('page', String(value))
    nextParams.set('view', 'pages')
    setParams(nextParams, { replace: true, preventScrollReset: true })
  }
  // A refresh must not silently authorize an old selection against newer data.
  // The selection bar is the feedback for selecting; the status line stays
  // reserved for outcomes so the two never say the same thing twice.
  const select = (source, { keepTray = false } = {}) => { if (busy) return; setSelected({ ...source, revision: source.revision || snapshot.revision }); if (!keepTray) setTrayOpen(false); setError(''); setMessage('') }
  const focusSlot = (destination, source) => requestAnimationFrame(() => {
    const element = destination.page ? root.current?.querySelector(`[data-page="${destination.page}"][data-slot="${destination.slot}"]`) : root.current?.querySelector(`[data-tray-member="${source.binder_card_id}"]`)
    element?.focus()
  })
  const focusSelection = () => requestAnimationFrame(() => {
    const source = selected?.placement_id ? root.current?.querySelector(`[data-placement="${selected.placement_id}"]`) : root.current?.querySelector(`[data-tray-member="${selected?.binder_card_id}"]`)
    ;(source || root.current?.querySelector('[data-move-selection]'))?.focus()
  })
  const flashSaved = (destination, source) => {
    clearTimeout(savedTimer.current)
    setSavedPocket(destination?.page
      ? { page: destination.page, slot: destination.slot }
      : source?.binder_card_id ? { tray: source.binder_card_id } : null)
    savedTimer.current = setTimeout(() => setSavedPocket(null), 1400)
  }
  const report = (text, { undoable = false, undoLabel = t('binderLayout.undo'), offWishlist = null } = {}) => {
    setMessage('')
    const action = 'min-h-11 shrink-0 font-semibold underline underline-offset-4'
    toast.success(undoable
      ? <span className="flex flex-wrap items-center gap-x-3">{text}<button type="button" className={action} onClick={() => handlers.current.undo()}>{undoLabel}</button>
        {offWishlist && <button type="button" className={action} onClick={async event => { event.currentTarget.disabled = true; if (await offWishlist()) report(t('wishlist.removed')) }}>{t('gotCard.clearWish')}</button>}</span>
      : text, { id: TOAST_ID, duration: offWishlist ? 10000 : undoable ? 6000 : 4000 })
  }
  // A card that lands in a slot waiting for one may still be on the wishlist.
  const wishlistAction = (cardId, at) => {
    const wish = wishes.find(w => w.page === at.page && w.slot === at.slot)
    return (wish && wishlistOffer?.(cardId, wish)) || null
  }
  const reportError = text => {
    setMessage('')
    toast.error(text, { id: TOAST_ID, duration: 10000, ariaProps: { role: 'alert', 'aria-live': 'assertive' } })
  }
  const undo = async () => {
    if (busy) return
    setBusy(true); setError('')
    try { await onUndo(); setSelected(null); report(t('binderLayout.undone')) }
    catch (e) { reportError(e.message) }
    finally { setBusy(false) }
  }
  // Emptying the tray is repetitive, so a tapped tray copy hands the selection
  // to the next one. A drag names its own card and never does.
  const commit = async (destination, source = selected, occupied = false, { keepGoing = false, fromBar = false } = {}) => {
    if (!source || busy) return
    setBusy(true); setError(''); setMessage(t('binderLayout.saving'))
    try {
      const result = await onMove({ binder_card_id: source.binder_card_id, placement_id: source.placement_id || null, page: destination.page, slot: destination.slot, confirm_occupied: occupied, expected_revision: source.revision })
      const following = keepGoing && result?.entries ? nextTrayEntry(result.entries.map(e => ({ ...entryById.get(e.binder_card_id), ...e })), source.binder_card_id, matchesTray) : null
      setSelected(following ? { binder_card_id: following.binder_card_id, entry: following, revision: result.revision } : null)
      setConfirmation(null); setChooser(false); setFilling(null)
      if (destination.page) navigatePage(destination.page)
      else setTrayOpen(true)
      report(t('binderLayout.saved'), { undoable: true, undoLabel: t('binderLayout.undoMove'), offWishlist: wishlistAction(source.entry?.card_id, destination) })
      flashSaved(destination, source)
      if (following && fromBar) refocusBar.current = true
      else focusSlot(destination, source)
    } catch (e) {
      // The chooser covers the page, so it keeps its own message.
      if (chooser) { setError(e.message); setMessage('') } else reportError(e.message)
      setConfirmation(null)
    }
    finally { setBusy(false) }
  }
  const place = (destination, source = dragSource.current || selected) => {
    if (!source || busy) return
    if (destination?.tray) { returnToTray(source); return }
    const occupant = placements.find(p => p.page === destination.page && p.slot === destination.slot)
    // A tray source has no placement id; comparing it to an empty slot would
    // match undefined === undefined and silently swallow the placement.
    if (source.placement_id && occupant?.id === source.placement_id) return
    const keepGoing = arranging && !dragSource.current && !source.placement_id
    if (occupant) { setChooser(false); setConfirmation({ keepGoing, source, destination, occupant: entries.find(e => e.binder_card_id === occupant.binder_card_id) }) }
    else commit(destination, source, false, { keepGoing })
  }
  // The same operation as the "Return to Not placed" button, used by both the
  // tray drop zone and the selection bar. A tray-origin copy has nothing to
  // return, so dropping it back on the tray is deliberately a no-op.
  const returnToTray = (source = dragSource.current || selected) => {
    if (!source || busy || !source.placement_id) return
    commit({ page: null, slot: null }, source)
  }
  const cancelDwell = () => { clearTimeout(dwellTimer.current); dwellTimer.current = null; setDwell(null); dwellLatched.current = false }
  const endDrag = () => {
    dragSource.current = null
    dragOrigin.current = null
    setDragGhost(null)
    setDragging(null)
    setDragOver(null)
    setTrayDrag(false)
    cancelDwell()
  }
  // The held copy follows the pointer and leans with the direction of travel.
  // The ghost is fixed and pointer-events: none, so it can never intercept a drop.
  const updateGhostAt = (x, y) => {
    if (!dragSource.current) return
    if (!x && !y) return
    const origin = dragOrigin.current
    const tilt = origin == null ? 0 : Math.max(-12, Math.min(12, Math.round((x - origin) / 12)))
    // Dragover fires continuously; skip sub-pixel work so the workspace is not
    // re-rendered for every event of a long drag.
    setDragGhost(previous => (previous && Math.hypot(x - previous.x, y - previous.y) < 3 && previous.tilt === tilt ? previous : { x, y, tilt }))
  }
  // Repeating a highlight over the same pocket must not re-render the workspace.
  const markDragTarget = target => {
    setDragOver(previous => (previous && target && previous.page === target.page && previous.slot === target.slot ? previous : target))
  }
  const startDrag = (event, source) => {
    const selection = { ...source, revision: snapshot.revision }
    const rect = event.currentTarget?.getBoundingClientRect?.()
    dragSource.current = selection
    dragOrigin.current = rect ? rect.left + rect.width / 2 : null
    select(selection, { keepTray: true })
    setDragging({ placement_id: source.placement_id, binder_card_id: source.binder_card_id })
    setDragGhost({ x: rect ? rect.left + rect.width / 2 : event.clientX, y: rect ? rect.top + rect.height / 2 : event.clientY, tilt: 0 })
    // Hide the browser's own drag image; the card ghost is the feedback.
    const blank = new Image()
    blank.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    try { event.dataTransfer?.setDragImage?.(blank, 0, 0) } catch { /* not supported everywhere */ }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', source.placement_id || String(source.binder_card_id))
  }
  // Touch has no HTML5 drag, so the grip drives a pointer drag instead.
  // touch-action:none on the grip keeps page scrolling on the card body.
  const startPointerDrag = (event, source) => {
    if (busy || event.pointerType === 'mouse') return
    const selection = { ...source, revision: snapshot.revision }
    const rect = event.currentTarget?.getBoundingClientRect?.()
    // Without the implicit touch capture, turning the page can remove the grip
    // while the finger is still down and the drag carries on.
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* nothing was captured */ }
    dragSource.current = selection
    select(selection, { keepTray: true })
    setDragging({ placement_id: source.placement_id, binder_card_id: source.binder_card_id })
    setDragGhost({ x: event.clientX, y: event.clientY, tilt: 0 })
    dragOrigin.current = rect ? rect.left + rect.width / 2 : event.clientX
    pointerDrag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false, source: selection }
  }
  const dwellOver = (event, direction, next) => {
    if (!dragSource.current || busy) return
    event.preventDefault()
    if (dwellLatched.current || dwellTimer.current) return
    setDwell(direction)
    dwellTimer.current = setTimeout(() => {
      dwellTimer.current = null; dwellLatched.current = true; setDwell(null)
      navigatePage(next); setMessage(binderMessage(t, 'page', { page: next }))
    }, 650)
  }
  const stopDwell = () => { cancelDwell(); dwellTimer.current = null }
  const activate = ({ page: number, slot, placement, entry }) => {
    if (!arranging) { if (entry) onOpen?.(entry, placement); else if (onFill) setFilling({ page: number, slot }); return }
    if (selected) place({ page: number, slot }, selected)
    else if (placement) select({ placement_id: placement.id, binder_card_id: placement.binder_card_id, entry })
    else if (onFill) setFilling({ page: number, slot })
  }
  const fillFromCollection = async item => {
    if (busy || !filling) return
    setBusy(true); setError(''); setMessage(t('binderLayout.saving'))
    try {
      await onFill({ collection_item_id: item.id, page: filling.page, slot: filling.slot, expected_revision: snapshot.revision })
      setFilling(null)
      report(t('binderLayout.filled'), { undoable: true, offWishlist: wishlistAction(item.card_id, filling) })
      flashSaved(filling)
      focusSlot(filling)
    } catch (e) { reportError(e.message) }
    finally { setBusy(false) }
  }
  const changeWish = async (request, text) => {
    if (busy || !filling) return
    setBusy(true); setError(''); setMessage(t('binderLayout.saving'))
    try {
      const result = await request({ page: filling.page, slot: filling.slot, expected_revision: snapshot.revision })
      // Null means the owner backed out of the question; the dialog stays.
      if (result === null) { setMessage(''); return }
      setFilling(null)
      // Undo brings the slot's wish back but not the wishlist entry, so it is
      // not offered when the owner just cleared both.
      if (result?.offWishlist) report(t('binderLayout.wishClearedBoth'))
      else report(text, { undoable: true })
      flashSaved(filling)
      focusSlot(filling)
    } catch (e) { reportError(e.message) }
    finally { setBusy(false) }
  }
  const showEmpty = () => { if (!emptySlot) return; navigatePage(emptySlot.page); flashSaved(emptySlot); focusSlot(emptySlot) }
  // Start on a page with room instead of one that is already full.
  const openChooser = () => { setDestinationPage(freeOn(currentPage) ? currentPage : emptySlot?.page || currentPage); setDestinationSlot(null); setError(''); setChooser(true) }
  // Outside Arrange a selection only exists for the open chooser.
  const dropSelection = () => { if (!arranging) setSelected(null) }
  // The card dialog hands over the exact copy it was opened from.
  useEffect(() => {
    if (!moveRequest) return
    const entry = entryById.get(moveRequest.binder_card_id)
    if (entry) { select({ ...moveRequest, entry }); openChooser() }
    onMoveRequestDone?.()
  }, [moveRequest])
  const openRemove = () => { setRemoveStep('choose'); setRemovePending(null); setRemoveError(''); setRemoveStale(false); setRemoving(true) }
  const closeRemove = () => {
    if (busy) return
    setRemoving(false); setRemoveStep('choose'); setRemoveError(''); setRemoveStale(false)
  }
  // Nothing is removed locally: the server answers with the next snapshot, so a
  // refused, stale or product-protected request leaves the binder as it was and
  // its message stays inside the dialog next to the action that raised it.
  const removeCopy = async removeOwned => {
    if (!selected || busy || !onRemove) return
    const source = selected
    setBusy(true); setRemovePending(removeOwned ? 'collection' : 'binder'); setRemoveError(''); setRemoveStale(false); setMessage('')
    try {
      await onRemove({ binder_card_id: source.binder_card_id, placement_id: source.placement_id || null, remove_owned_copy: removeOwned, expected_revision: source.revision })
      setRemoving(false); setRemoveStep('choose'); setSelected(null); endDrag()
      report(removeOwned ? t('binderLayout.removedFromCollection') : t('binderLayout.removedFromBinder'), { undoable: !removeOwned })
      requestAnimationFrame(() => arrangeRef.current?.focus())
    } catch (e) {
      setRemoveError(e.message)
      setRemoveStale(e.status === 409)
    } finally { setBusy(false); setRemovePending(null) }
  }
  const trayTargeted = trayDrag || Boolean(pointerTarget?.tray)
  const spreadSingle = spread && pages.length === 1
  const targetText = target?.kind === 'missing' ? t('binderLayout.targetMissing') : target?.kind === 'choices' ? t('binderLayout.targetChoices') : target?.moved ? t('binderLayout.targetMoved') : ''

  // Beside the pages these cost no height; a row above would shrink them.
  const toolsInTray = wide && sideTray
  const arrangeTools = <>
      <button type="button" className="btn-ghost min-h-11 px-3 py-1 text-sm" disabled={busy || !emptySlot} onClick={showEmpty}><SearchX size={16} aria-hidden />{t('binderLayout.findEmpty')}</button>
      <ul className="binder-hints" aria-hidden="true">
        <li className="binder-hint"><MousePointerClick size={14} />{t('binderLayout.arrangeHintSelect')}</li>
        <li className="binder-hint"><GripVertical size={14} />{t('binderLayout.arrangeHintDrag')}</li>
        <li className="binder-hint"><ArrowRight size={14} />{t('binderLayout.arrangeHintTurn')}</li>
      </ul>
  </>
  const controls = <>
      {canFit && <div className="inline-flex gap-1 rounded-xl border border-border bg-bg-card p-1" role="group" aria-label={t('binderLayout.fit')}>
        {['page', 'width'].map(value => <button key={value} type="button" className={`btn-ghost min-h-9 px-3 py-1 text-sm ${fit === value ? 'border-brand-red bg-brand-red/15 text-brand-red' : ''}`} aria-pressed={fit === value} onClick={() => { setFit(value); globalThis.localStorage?.setItem(FIT_KEY, value) }}>{t(value === 'page' ? 'binderLayout.fitPage' : 'binderLayout.fitWidth')}</button>)}
      </div>}
      {!readOnly && <>
        {arranging && <button type="button" className="btn-ghost min-h-11 min-w-0 flex-1 px-2 sm:hidden" disabled={busy || !emptySlot} onClick={showEmpty}><SearchX size={16} className="shrink-0" aria-hidden />{t('binderLayout.findEmpty')}</button>}
        <button ref={arrangeRef} className={`${arranging ? 'btn-primary' : 'btn-secondary'} min-h-11 px-3 sm:px-4`} aria-pressed={arranging} disabled={busy} onClick={() => { setArranging(!arranging); setSelected(null); setConfirmation(null); setError('') }}>{arranging ? <Check size={16} aria-hidden /> : <Move size={16} aria-hidden />}{arranging ? <><span className="sm:hidden" aria-hidden>{t('binderTypes.done')}</span><span className="sr-only sm:not-sr-only">{t('binderLayout.done')}</span></> : t('binderLayout.arrange')}</button>
        <button className={`btn-ghost min-h-11 px-3 sm:px-4 ${arranging || snapshot.can_undo ? '' : 'hidden sm:inline-flex'}`} title={t('binderLayout.undo')} disabled={!snapshot.can_undo || busy} onClick={undo}><Undo2 size={16} aria-hidden /><span className="sr-only sm:not-sr-only">{t('binderLayout.undo')}</span></button>
      </>}
  </>
  const selectionBar = selected && arranging && !dragging && <BinderSelectionBar inline={inlineBar} t={t} selected={selected} readOnly={readOnly} busy={busy} trayInset={sideTray ? trayWidth + TRAY_GAP : 0} frame={frame} onMove={openChooser} onPlaceNext={emptySlot ? () => commit(emptySlot, selected, false, { keepGoing: true, fromBar: true }) : undefined} onReturn={() => returnToTray(selected)} onEdit={canEdit(selected.entry) ? () => { setSelected(null); onEdit(selected.entry) } : undefined} onRemove={onRemove ? openRemove : undefined} onCancel={() => { setSelected(null); endDrag() }} />

  return <div ref={root} className={`binder-workspace space-y-3 ${selected && !inlineBar ? 'binder-has-selection' : ''}`} style={{ '--binder-accent': accent || 'var(--color-brand-red)', '--binder-direction': direction, marginBottom: onScreen ? `${Math.min(0, 16 - below)}px` : undefined }} aria-busy={busy} onDragOver={event => updateGhostAt(event.clientX, event.clientY)}>
    {readOnly && <p className="text-sm text-text-secondary">{binderMessage(t, 'summary', { placed: snapshot.placed_count, unplaced: snapshot.unplaced_count, total: layout.page_count * pageSlotCount })}{wishes.length > 0 && ` · ${binderMessage(t, 'wantedCount', { count: wishes.length })}`}</p>}
    {targetText && <p data-target-notice tabIndex={-1} role="status" className="rounded-xl border border-yellow/30 bg-yellow/5 p-3 text-sm">{targetText}</p>}
    {target?.kind === 'choices' && <ul className="flex flex-wrap gap-2">{target.placements.map(p => <li key={p.id}><Link className="btn-secondary text-xs" to={binderLocationHref({ ...p, placement_id: p.id, binder_id: binderId }, handle)}>{binderMessage(t, 'location', p)}</Link></li>)}</ul>}
    {/* One row on a wide screen: every line above the pages costs card size. */}
    <div className="flex flex-wrap items-center gap-2">
      <nav aria-label={t('binderLayout.navigation')} className="flex w-full items-center justify-between gap-1 rounded-xl border border-border bg-bg-card p-1 sm:gap-2 lg:w-auto">
        <button type="button" data-turn="previous" data-turn-to={Math.max(1, pages[0] - (spread ? 2 : 1))} className={`btn-secondary order-1 min-h-11 px-3 sm:px-4 ${dwell === 'previous' ? 'binder-dwell' : ''}`} disabled={pages[0] <= 1 || busy} onClick={() => navigatePage(pages[0] - (spread ? 2 : 1))} onDragOver={e => dwellOver(e, 'previous', Math.max(1, pages[0] - (spread ? 2 : 1)))} onDragLeave={stopDwell} onDrop={e => { e.preventDefault(); stopDwell() }}><ArrowLeft size={16} aria-hidden /><span className="sr-only sm:not-sr-only lg:sr-only 2xl:not-sr-only">{t('binderLayout.previous')}</span></button>
        <label className="order-2 flex min-w-0 flex-1 items-center gap-2 text-sm sm:flex-none"><span className="sr-only">{t('binderLayout.goToPage')}</span><select aria-label={t('binderLayout.goToPage')} className="select min-h-11 w-full sm:w-auto" value={currentPage} disabled={busy} onChange={e => navigatePage(Number(e.target.value))}>{pageOptions.map(n => <option key={n} value={n}>{binderMessage(t, 'pageOf', { page: n, count: layout.page_count })}</option>)}</select></label>
        <button className="btn-ghost order-4 min-h-11 px-3 sm:order-3 sm:px-4" title={t('binderLayout.overview')} onClick={() => setOverview(true)}><LayoutGrid size={16} aria-hidden /><span className="sr-only sm:not-sr-only">{t('binderLayout.overview')}</span></button>
        <button type="button" data-turn="next" data-turn-to={Math.min(layout.page_count, pages.at(-1) + 1)} className={`btn-secondary order-3 min-h-11 px-3 sm:order-4 sm:px-4 ${dwell === 'next' ? 'binder-dwell' : ''}`} disabled={pages.at(-1) >= layout.page_count || busy} onClick={() => navigatePage(pages.at(-1) + 1)} onDragOver={e => dwellOver(e, 'next', Math.min(layout.page_count, pages.at(-1) + 1))} onDragLeave={stopDwell} onDrop={e => { e.preventDefault(); stopDwell() }}><span className="sr-only sm:not-sr-only lg:sr-only 2xl:not-sr-only">{t('binderLayout.next')}</span><ArrowRight size={16} aria-hidden /></button>
      </nav>
      {/* The selection takes the search's place unless both have room. */}
      {(!(inlineBar && selectionBar) || width >= 1650) && <input type="search" className={`input min-h-11 min-w-28 flex-1 sm:min-w-40 ${arranging && !filter ? 'hidden sm:block' : ''}`} aria-label={t('binderLayout.find')} placeholder={t('binderLayout.find')} value={filter} onChange={e => setFilter(e.target.value)} />}
      {filter && <><span className="py-3 text-xs text-text-secondary">{binderMessage(t, 'matches', { count: matchingPlacements.length })}</span><button className="btn-secondary min-h-11" disabled={!matchingPlacements.length} onClick={() => { const next = matchingPlacements.find(p => p.page > currentPage) || matchingPlacements[0]; navigatePage(next.page); requestAnimationFrame(() => root.current?.querySelector(`[data-placement="${next.id}"]`)?.focus()) }}>{t('binderLayout.nextMatch')}</button></>}
      {inlineBar && selectionBar}
      {controlsSlot && wide ? createPortal(controls, controlsSlot) : controls}
    </div>
    {arranging && <>
      {/* The full instructions stay available to screen readers; the visible
          version is three scannable hints instead of one dense paragraph. */}
      <p className="sr-only">{t('binderLayout.arrangeHelp')}</p>
      {!toolsInTray && <div className="hidden flex-wrap items-center gap-2 sm:flex">
        {arrangeTools}
      </div>}
    </>}
    {!readOnly && !arranging && snapshot.placed_count === 0 && snapshot.unplaced_count > 0 && <p className="binder-empty-state">{t('binderLayout.emptyBinder')}</p>}
    <div className="grid items-start gap-4" style={{ gridTemplateColumns: sideTray ? `minmax(0,1fr) ${trayWidth}px` : 'minmax(0,1fr)' }}>
      <div ref={spreadRef} style={fitting ? { width: '100%', maxWidth: `${spreadWidth}px`, marginInline: 'auto' } : undefined} className={`binder-spread gap-3 ${spreadSingle ? 'binder-spread-single' : spread ? 'grid grid-cols-2' : 'grid grid-cols-1'}`}>
        {pages.map(number => <div key={number} className="binder-page-reveal"><BinderPage number={number} layout={layout} wishes={wishes} placements={placements} entries={entries} selected={selected} highlight={highlighted} dragTarget={pointerTarget || dragOver} saved={savedPocket} dragging={dragging} arranging={arranging} canFill={Boolean(onFill) && !readOnly} busy={busy} readOnly={readOnly} filter={filter} section={pageSections.get(number)} onOpenSections={onOpenSections ? () => onOpenSections(number) : undefined} onActivate={activate} onDragStart={startDrag} onDragEnd={endDrag} onPointerDragStart={startPointerDrag} onDragTarget={markDragTarget} onDrop={(page, slot) => { place({ page, slot }); endDrag() }} t={t} /></div>)}
      </div>
      <section
        className={`binder-tray rounded-2xl border border-border bg-bg-card p-3 space-y-3 ${fitTray ? 'flex flex-col' : ''} ${trayTargeted ? 'binder-tray-drop' : ''}`}
        style={fitTray ? { maxHeight: `${Math.max(360, fitHeight)}px` } : undefined}
        aria-label={t('binderLayout.notPlaced')}
        data-tray-drop=""
        onDragEnter={event => { if (!dragSource.current) return; event.preventDefault(); setTrayDrag(true) }}
        onDragOver={event => { if (!dragSource.current) return; event.preventDefault(); if (!trayDrag) setTrayDrag(true) }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setTrayDrag(false) }}
        onDrop={event => { if (!dragSource.current) return; event.preventDefault(); setTrayDrag(false); returnToTray(); endDrag() }}
      >
        {sideTray ? <h3 className="flex min-h-11 items-center justify-between gap-2 text-sm font-semibold">{t('binderLayout.notPlaced')}<span className="binder-tray-count">{snapshot.unplaced_count}</span></h3> : <button type="button" className="binder-tray-toggle flex min-h-11 w-full items-center justify-between gap-2 text-sm font-semibold" aria-expanded={trayOpen} aria-controls="binder-tray" onClick={() => setTrayOpen(!trayOpen)}><span className="flex items-center gap-2"><ChevronDown size={16} className={trayOpen ? 'binder-tray-chevron-open' : ''} aria-hidden />{t('binderLayout.notPlaced')}</span><span className="binder-tray-count">{snapshot.unplaced_count}</span></button>}
        {trayTargeted && <p className="binder-tray-drop-hint">{t('binderLayout.dropToTray')}</p>}
        {(sideTray || trayOpen) && <div id="binder-tray" className={`space-y-3 ${fitTray ? 'flex min-h-0 flex-col' : ''}`}>
          {arranging && toolsInTray ? <div className="flex shrink-0 flex-wrap items-center gap-2">{arrangeTools}</div> : <p className="text-xs text-text-secondary">{readOnly ? t('binderLayout.trayHelpPublic') : t('binderLayout.trayHelp')}</p>}
          {!readOnly && snapshot.placed_count >= layout.page_count * pageSlotCount && snapshot.unplaced_count > 0 && <p className="text-xs text-yellow">{t('binderLayout.full')}</p>}
          <label className="block text-xs text-text-secondary">{t('binderLayout.filterTray')}<input className="input mt-1 w-full" value={trayFilter} onChange={e => setTrayFilter(e.target.value)} /></label>
          <div className="grid shrink-0 grid-cols-2 gap-1 rounded-xl border border-border bg-bg-card p-1" role="group" aria-label={t('binderLayout.imageSize')}>
            {[false, true].map(large => <button key={String(large)} type="button" className={`btn-ghost min-h-9 justify-center px-3 py-1 text-sm ${largeImages === large ? 'border-brand-red bg-brand-red/15 text-brand-red' : ''}`} aria-pressed={largeImages === large} onClick={() => chooseLargeImages(large)}>{t(large ? 'binderLayout.largeImages' : 'binderLayout.smallImages')}</button>)}
          </div>
          <ul className={`overflow-y-auto space-y-2 ${fitTray ? 'min-h-0' : largeImages ? 'max-h-[75vh]' : 'max-h-[32rem]'}`}>
            {trayEntries.filter(matchesTray).map(entry => <li
              key={entry.binder_card_id}
              data-tray-row={entry.binder_card_id}
              className={`rounded-xl border border-border bg-bg-surface p-2 ${arranging && !entry.unresolved && !busy ? 'binder-tray-grab' : ''} ${dragging?.binder_card_id === entry.binder_card_id ? 'binder-tray-row-dragging' : ''} ${savedPocket?.tray === entry.binder_card_id ? 'binder-tray-saved' : ''}`}
              draggable={(!readOnly && arranging && !entry.unresolved && !busy) || undefined}
              onDragStart={arranging && !entry.unresolved && !busy ? event => startDrag(event, { binder_card_id: entry.binder_card_id, entry }) : undefined}
              onDragEnd={arranging && !entry.unresolved ? endDrag : undefined}
            >
              {/* Large images put the name above a full-width card. The thumbnail
                  is a div rather than a button so that, while arranging, a drag
                  can start on it too (Firefox never drags from a button). */}
              <div className={`flex items-center gap-3 ${largeImages ? 'flex-wrap' : ''}`}><div role="button" tabIndex={0} data-tray-zoom={entry.binder_card_id} className={`${largeImages ? 'order-last w-full basis-full' : !sideTray || trayWidth >= 340 ? 'w-20 shrink-0' : 'w-16 shrink-0'} cursor-zoom-in rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red`} aria-label={`${t('card.zoomImage')}: ${entry.name}`} onClick={() => setZoom(entry)} onKeyDown={event => { if (event.key !== 'Enter' && event.key !== ' ') return; event.preventDefault(); setZoom(entry) }}><div className={`pointer-events-none ${largeImages ? 'mx-auto max-w-72' : ''}`}><Artwork entry={entry} readOnly={readOnly} size={largeImages ? 'large' : 'small'} plain={!largeImages} /></div></div><div className="min-w-0 flex-1"><button data-tray-member={entry.binder_card_id} className="min-h-11 text-left text-sm font-medium underline-offset-4 hover:underline" disabled={busy || (arranging && entry.unresolved)} onClick={() => arranging ? select({ binder_card_id: entry.binder_card_id, entry }) : onOpen?.(entry)}>{entry.name} <span className="text-text-secondary">×{entry.unplaced_quantity}</span></button>{(entry.set_name || entry.number) && <p className="text-xs text-text-secondary">{[entry.set_name, entry.number && `#${entry.number}`].filter(Boolean).join(' · ')}</p>}<p className="text-xs text-text-secondary">{[entry.variant, entry.condition, entry.lang].filter(Boolean).join(' · ')}</p></div>
                {!arranging && canEdit(entry) && <button type="button" className="btn-ghost min-h-11 min-w-11 shrink-0 justify-center px-0" aria-label={`${t('binderLayout.editCard')}: ${entry.name}`} title={t('binderLayout.editCard')} onClick={() => onEdit(entry)}><Pencil size={16} aria-hidden /></button>}
                {arranging && !entry.unresolved && <button type="button" draggable={!busy} className="binder-tray-drag" aria-label={`${t('binderLayout.drag')} ${entry.name}`} title={t('binderLayout.dragHint')} onDragStart={event => startDrag(event, { binder_card_id: entry.binder_card_id, entry })} onDragEnd={endDrag} onPointerDown={event => startPointerDrag(event, { binder_card_id: entry.binder_card_id, entry })}><GripVertical size={16} aria-hidden /></button>}
              </div>
              {entry.unresolved && !readOnly && <p className="mt-2 text-xs text-yellow">{t('binderLayout.unresolved')}</p>}
            </li>)}
          </ul>
          {!trayEntries.length && <p className="text-xs text-text-secondary">{t('binderLayout.trayEmpty')}</p>}
        </div>}
      </section>
    </div>
    {zoom && <TrayZoom entry={zoom} readOnly={readOnly} onClose={() => setZoom(null)} />}
    {dragGhost && dragSource.current?.entry && <div className="binder-drag-ghost" aria-hidden="true" style={{ left: `${dragGhost.x}px`, top: `${dragGhost.y}px`, '--binder-ghost-tilt': `${dragGhost.tilt}deg` }}><Artwork entry={dragSource.current.entry} readOnly={readOnly} /></div>}
    {!inlineBar && selectionBar}
    <div className="sr-only" role="status" aria-live="polite">{busy ? t('binderLayout.saving') : message}</div>
    <Modal isOpen={overview} onClose={() => setOverview(false)} title={t('binderLayout.overview')} size="xl">
      <div className="grid grid-cols-2 gap-2 p-4 sm:grid-cols-4 lg:grid-cols-6">{pageOptions.map(number => {
        const count = placements.filter(p => p.page === number).length
        const section = pageSections.get(number)
        return <button key={number} className={`binder-overview-page min-h-20 ${pages.includes(number) ? 'binder-overview-page-active' : ''}`} aria-pressed={pages.includes(number)} onClick={() => { navigatePage(number); setOverview(false) }}>
          <span className="flex items-baseline justify-between gap-2"><span className="text-sm font-semibold">{binderMessage(t, 'page', { page: number })}</span><span className="text-xs tabular-nums text-text-secondary">{count} / {pageSlotCount}</span></span>
          {section && <span className="mt-1 flex min-w-0"><SectionLabel t={t} section={section} /></span>}
          <span className="binder-page-meter mt-2"><span style={{ width: `${pageSlotCount ? (count / pageSlotCount) * 100 : 0}%` }} /></span>
          <span className="mt-2 block"><BinderMiniGrid number={number} layout={layout} wishes={wishes} placements={placements} entries={entryById} readOnly={readOnly} /></span>
        </button>
      })}</div>
    </Modal>
    {selected && <Modal isOpen={chooser} onClose={busy ? undefined : () => { setChooser(false); dropSelection() }} title={t('binderLayout.moveTo')}>
      <form className="space-y-4 p-4 sm:p-5" onSubmit={event => { event.preventDefault(); if (destinationSlot) place({ page: destinationPage, slot: destinationSlot }, selected) }}>
        <div className="mx-auto w-full max-w-[22rem] space-y-4">
          <div className="flex items-center gap-3 rounded-xl border border-border bg-bg-surface p-2">
            <div className="w-9 shrink-0" aria-hidden="true"><Artwork entry={selected.entry} readOnly={readOnly} /></div>
            <p className="text-sm font-semibold">{binderMessage(t, 'selected', { name: selected.entry.name })}</p>
          </div>
          <div className="flex flex-wrap items-end justify-between gap-2">
            <label className="block space-y-1 text-sm"><span>{t('binderLayout.goToPage')}</span><select className="select min-h-11 w-full" value={destinationPage} disabled={busy} onChange={e => { setDestinationPage(Number(e.target.value)); setDestinationSlot(null) }}>{pageOptions.map(n => <option key={n} value={n}>{binderMessage(t, 'pageWithFree', { page: n, free: freeOn(n) })}</option>)}</select></label>
            <p className="pb-3 text-xs text-text-secondary">{binderMessage(t, 'pageFree', { free: freeOn(destinationPage), total: pageSlotCount })}</p>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">{t('binderLayout.slot')}</p>
            <DestinationGrid t={t} page={destinationPage} layout={layout} wishes={wishes} placements={placements} entries={entries} selected={selected} value={destinationSlot} onChange={setDestinationSlot} busy={busy} readOnly={readOnly} />
          </div>
        </div>
        {error && <p role="alert" className="text-sm text-brand-red">{error}</p>}
        <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-card px-4 py-3 sm:-mx-5 sm:px-5">
          <p className="text-xs text-text-secondary" aria-live="polite">{destinationSlot ? binderMessage(t, 'location', { page: destinationPage, slot: destinationSlot }) : t('binderLayout.chooseSlot')}</p>
          <div className="flex flex-wrap gap-2"><button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={() => { setChooser(false); dropSelection() }}>{t('common.cancel')}</button><button type="submit" className="btn-primary min-h-11" disabled={busy || !destinationSlot}>{t('binderLayout.move')}</button></div>
        </div>
      </form>
    </Modal>}
    {filling && <BinderFillDialog
      t={t}
      destination={filling}
      trayEntries={trayEntries}
      items={fillItems}
      wish={wishes.find(w => w.page === filling.page && w.slot === filling.slot)}
      onWish={wish => changeWish(at => onWish({ ...at, ...wish }), t('binderLayout.wishSaved'))}
      onClearWish={() => changeWish(onClearWish, t('binderLayout.wishCleared'))}
      busy={busy}
      onPlace={entry => commit(filling, { binder_card_id: entry.binder_card_id, entry, revision: snapshot.revision })}
      onFill={fillFromCollection}
      onClose={() => setFilling(null)}
    />}
    {selected && onRemove && <BinderRemoveDialog
      isOpen={removing}
      t={t}
      entry={selected.entry}
      location={selectedLocation}
      step={removeStep}
      pending={removePending}
      stale={removeStale}
      error={removeError}
      onClose={closeRemove}
      onRemoveBinder={() => removeCopy(false)}
      onRemoveCollection={() => { setRemoveError(''); setRemoveStale(false); setRemoveStep('confirm') }}
      onBack={() => { setRemoveError(''); setRemoveStale(false); setRemoveStep('choose') }}
      onConfirm={() => removeCopy(true)}
    />}
    <ConfirmDialog isOpen={Boolean(confirmation)} onClose={() => { setConfirmation(null); focusSelection(); dropSelection() }} onConfirm={() => commit(confirmation.destination, confirmation.source, true, { keepGoing: confirmation.keepGoing })} title={selected?.placement_id ? t('binderLayout.swapTitle') : t('binderLayout.replaceTitle')} message={confirmation ? binderMessage(t, confirmation.source.placement_id ? 'swapHelp' : 'replaceHelp', { name: confirmation.source.entry.name, other: confirmation.occupant?.name, page: confirmation.destination.page, slot: confirmation.destination.slot }) : ''} confirmLabel={confirmation?.source.placement_id ? t('binderLayout.swap') : t('binderLayout.replace')} cancelLabel={t('common.cancel')} isPending={busy} />
  </div>
}
