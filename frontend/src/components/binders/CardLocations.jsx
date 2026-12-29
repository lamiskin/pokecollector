import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Loader2, MapPin, Trash2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { getApiErrorMessage, getCardLocations, removeBinderCopy, undoBinderLayout } from '../../api/client'
import { getPublicCardLocations } from '../../api/publicClient'
import { useConfirmDialog } from '../../contexts/ConfirmDialogContext'
import { useSettings } from '../../contexts/SettingsContext'
import { binderLocationHref, binderMessage } from '../../utils/binderLayout'

const REMOVED_TOAST = 'binder-copy-removed'
const locationKey = location => `${location.binder_id}-${location.placement_id || `tray-${location.binder_card_id}`}`

// The confirmation names the binder and, for a placed copy, the slot that frees
// up. The binder copy always leaves; the collection copy is never touched.
export function locationRemovalPrompt(t, location) {
  const message = location.placement_id
    ? binderMessage(t, 'removeLocationBodyPlaced', { page: location.page, slot: location.slot })
    : location.quantity > 1
      ? binderMessage(t, 'removeLocationBodyMany')
      : t('binderLayout.removeLocationBodyUnplaced')
  return {
    title: binderMessage(t, 'removeLocationTitle', { binder: location.binder_name }),
    message,
    confirmLabel: t('binderLayout.removeLocationConfirm'),
    destructive: true,
  }
}

export function CardLocationRow({ location, t, handle, current = false, pending = false, disabled = false, onRemove, onNavigate }) {
  const removeLabel = binderMessage(t, 'removeLocation', { binder: location.binder_name })
  return <li className="flex items-center gap-1">
    {/* The link keeps the whole row except the remove target, so a phone tap
        still opens the binder without landing on the destructive button. */}
    <Link className="group flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 rounded-lg p-2 text-sm text-text-primary hover:bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red" aria-current={current || undefined} to={binderLocationHref(location, handle)} onClick={onNavigate}>
      <span className="min-w-0 truncate group-hover:underline underline-offset-4">{location.binder_name}</span>
      <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs tabular-nums ${current ? 'bg-blue/20 text-text-primary' : 'bg-bg-elevated text-text-secondary group-hover:bg-bg-surface'}`}>{current && `${t('binderLayout.thisCopy')} · `}{location.page ? binderMessage(t, 'location', location) : binderMessage(t, 'unplacedCopies', { count: location.quantity })}</span>
    </Link>
    {!handle && onRemove && <button
      type="button"
      className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-brand-red hover:bg-brand-red/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red disabled:opacity-50"
      aria-label={removeLabel}
      title={removeLabel}
      disabled={disabled}
      onClick={() => onRemove(location)}
    >
      {pending ? <Loader2 size={16} className="animate-spin" aria-hidden /> : <Trash2 size={16} aria-hidden />}
    </button>}
  </li>
}

// `compact` is the links-only form for lists of prints: no heading, no removal,
// and nothing at all until there is somewhere to jump to. `currentPlacementId`
// marks the copy the dialog was opened from; a new `version` refetches the list.
export default function CardLocations({ cardId, collectionItemId, handle, compact = false, currentPlacementId, version, onNavigate }) {
  const { t } = useSettings()
  const confirm = useConfirmDialog()
  const client = useQueryClient()
  const [state, setState] = useState({ loading: true, locations: [], looseCopies: null })
  const [retry, setRetry] = useState(0)
  const [pendingKey, setPendingKey] = useState(null)
  useEffect(() => {
    let cancelled = false
    setState({ loading: true, locations: [], looseCopies: null })
    const request = handle ? getPublicCardLocations(handle, cardId) : getCardLocations(cardId, collectionItemId)
    request.then(data => { if (!cancelled) setState({ locations: data.locations || [], looseCopies: data.loose_copies }) })
      .catch(() => { if (!cancelled) setState({ error: true, locations: [], looseCopies: null }) })
    return () => { cancelled = true }
  }, [cardId, collectionItemId, handle, retry, version])

  const refresh = () => {
    for (const queryKey of [['card-locations'], ['binder-cards'], ['binders'], ['binder-layout'], ['collection'], ['collection-unfiled-summary'], ['duplicates']]) client.invalidateQueries({ queryKey })
    setRetry(n => n + 1)
  }
  const undoRemoval = async (binderId, revision) => {
    try {
      await undoBinderLayout(binderId, revision)
      toast.success(t('binderLayout.undone'), { id: REMOVED_TOAST })
      refresh()
    } catch (error) {
      toast.error(getApiErrorMessage(error, t('binderLayout.failed')), { id: REMOVED_TOAST })
    }
  }

  const removeOne = async location => {
    if (!(await confirm(locationRemovalPrompt(t, location)))) return
    setPendingKey(locationKey(location))
    try {
      // One explicit copy-level removal: no revision, and the owned collection
      // copy stays. This panel only refetches its own list afterwards.
      const result = await removeBinderCopy(location.binder_id, {
        binder_card_id: location.binder_card_id,
        placement_id: location.placement_id || null,
        remove_owned_copy: false,
      })
      toast.success(result?.can_undo
        ? <span className="flex items-center gap-3">{t('binderLayout.removedFromBinder')}<button type="button" className="min-h-11 shrink-0 font-semibold underline underline-offset-4" onClick={() => undoRemoval(location.binder_id, result.revision)}>{t('binderLayout.undo')}</button></span>
        : t('binderLayout.removedFromBinder'), { id: REMOVED_TOAST, duration: result?.can_undo ? 6000 : 4000 })
      refresh()
    } catch (error) {
      // Keep the row until the server confirms, so a refused removal never
      // hides a location that still exists.
      toast.error(getApiErrorMessage(error, t('binderLayout.removeLocationFailed')))
    } finally {
      setPendingKey(null)
    }
  }

  if (compact) {
    if (!state.locations.length) return null
    return <ul aria-label={t('binderLayout.locations')}>
      {state.locations.map(location => <CardLocationRow key={locationKey(location)} location={location} t={t} handle={handle} onNavigate={onNavigate} />)}
    </ul>
  }

  const looseLine = !handle && Number(state.looseCopies) > 0 ? (
    <p className="text-xs text-text-secondary">
      {state.looseCopies === 1
        ? t('binderLayout.looseCopiesOne')
        : binderMessage(t, 'looseCopies', { count: state.looseCopies })}
    </p>
  ) : null

  return <section className="rounded-xl border border-border bg-bg-card p-3 space-y-2" aria-label={t('binderLayout.locations')}>
    <h3 className="flex items-center gap-2 text-sm font-semibold"><MapPin size={15} aria-hidden />{t('binderLayout.locations')}</h3>
    {state.loading ? <p className="text-xs text-text-secondary" role="status">{t('common.loading')}</p> : state.error ? <button className="btn-ghost text-xs" onClick={() => setRetry(n => n + 1)}>{t('binderLayout.retryLocations')}</button> : state.locations.length ? <>
      <ul className="max-h-48 overflow-y-auto space-y-1">
        {state.locations.map(location => <CardLocationRow
          key={locationKey(location)}
          location={location}
          t={t}
          handle={handle}
          current={Boolean(currentPlacementId) && location.placement_id === currentPlacementId}
          pending={pendingKey === locationKey(location)}
          disabled={Boolean(pendingKey)}
          onRemove={removeOne}
          onNavigate={onNavigate}
        />)}
      </ul>
      {looseLine}
    </> : (looseLine || <p className="text-xs text-text-secondary">{t('binderLayout.noLocations')}</p>)}
  </section>
}
