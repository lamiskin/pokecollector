import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, Heart, Plus } from 'lucide-react'
import { getSpeciesDirectory, searchCards } from '../../api/client'
import { useSettings } from '../../contexts/SettingsContext'
import BinderWishArt from './BinderWishArt'
import BinderWishChoices from './BinderWishChoices'
import { acceptedCards, binderMessage, wishTitle } from '../../utils/binderLayout'
import { CARD_VARIANTS, getSelectableVariants } from '../../utils/cardVariants'
import { speciesName } from '../../utils/species'
import { normalizeSearchText, textIncludes } from '../../utils/textSearch'

const PAGE = 24
// The server's limit for one slot.
const MAX_CARDS = 60
const fromCatalogue = card => ({ ...card, card_id: card.id, set_name: card.set_ref?.name || card.set_name })
// The lowest condition is left out: accepting it is the same as "any".
const CONDITIONS = ['Mint', 'NM', 'LP', 'MP']

/**
 * Picks what a slot is waiting for, then how picky to be about it. One card is
 * the normal case; more can be added when any of several would do. With
 * `onPickCard` it is the wishlist's search instead: one tap adds a card, and
 * there is no "any Pokémon" option, as only a binder slot can hold that.
 */
export default function BinderWishForm({ t, wish, busy, wishlisted, onPickCard, onSave, onCancel }) {
  const { settings } = useSettings()
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [limit, setLimit] = useState(PAGE)
  // The species, or the cards any one of which will do. The first is shown.
  const [chosen, setChosen] = useState(() => !wish ? [] : wish.dex_id ? [wish] : acceptedCards(wish))
  const [picking, setPicking] = useState(false)
  const choice = chosen[0] || null
  const group = chosen.length > 1
  const [variant, setVariant] = useState(wish?.variant || '')
  const [normalOnly, setNormalOnly] = useState(Boolean(wish?.normal_only))
  const [condition, setCondition] = useState(wish?.condition || '')
  useEffect(() => {
    const timer = setTimeout(() => { setTerm(search.trim()); setLimit(PAGE) }, 300)
    return () => clearTimeout(timer)
  }, [search])
  const { data: directory } = useQuery({ queryKey: ['species-directory'], queryFn: getSpeciesDirectory, staleTime: 24 * 60 * 60 * 1000, enabled: !onPickCard })
  const { data: catalogue, isFetching, isError } = useQuery({
    queryKey: ['binder-wish-search', term, limit],
    queryFn: () => searchCards({ name: term, lang: 'all', page: 1, page_size: limit }).then(r => r.data),
    enabled: term.length >= 2,
    placeholderData: (previous, query) => query?.queryKey[1] === term ? previous : undefined,
  })
  const { data: printings } = useQuery({
    queryKey: ['binder-wish-printings', choice?.name, choice?.lang],
    queryFn: () => searchCards({ name: choice.name, name_match: 'exact', lang: choice.lang || 'all', page: 1, page_size: MAX_CARDS + 1, sort_by: 'release_date', sort_order: 'desc' }).then(r => r.data),
    enabled: Boolean(choice && !choice.dex_id && !onPickCard),
    staleTime: 5 * 60 * 1000,
  })
  const isChosen = card => chosen.some(other => other.card_id === card.card_id)
  const otherPrintings = (printings?.data || []).map(fromCatalogue)
    // A Pocket card cannot go in a sleeve, so it is never added by the batch.
    .filter(card => !card.is_digital && !isChosen(card))
  const tooMany = Number(printings?.total_count) > MAX_CARDS || chosen.length + otherPrintings.length > MAX_CARDS
  const query = normalizeSearchText(useDeferredValue(search))
  const species = useMemo(() => onPickCard || picking || query.length < 2 ? [] : (Array.isArray(directory) ? directory : [])
    .map(entry => ({ dex_id: entry.dex_id, name: speciesName(entry, settings.language), names: [entry.name_en, entry.name_de] }))
    .filter(entry => entry.names.some(name => textIncludes(name, query)))
    // The exact name first, so "Mew" is not behind "Mewtwo".
    .sort((a, b) => b.names.some(n => normalizeSearchText(n) === query) - a.names.some(n => normalizeSearchText(n) === query) || a.dex_id - b.dex_id)
    .slice(0, 6), [directory, onPickCard, picking, query, settings.language])
  const cards = term.length >= 2 ? catalogue?.data || [] : []
  const pick = option => {
    if (onPickCard) return onPickCard(option)
    if (picking) return setChosen(isChosen(option) ? chosen.filter(card => card.card_id !== option.card_id) : [...chosen, option])
    setChosen([option]); setVariant(''); setCondition(''); setNormalOnly(false)
  }
  const startPicking = () => { setSearch(choice.name); setTerm(choice.name); setLimit(PAGE); setPicking(true) }
  const startOver = () => { setChosen([]); setSearch(''); setTerm('') }

  if (choice && !picking) {
    const finishes = choice.dex_id || group || choice.card_id === wish?.card_id ? CARD_VARIANTS : getSelectableVariants(choice)
    return <form className="space-y-4" onSubmit={event => {
      event.preventDefault()
      onSave({ card_id: choice.dex_id ? null : choice.card_id, dex_id: choice.dex_id || null, variant: variant || null, condition: condition || null,
        ...(group ? { alternate_card_ids: chosen.slice(1).map(card => card.card_id) } : {}), ...(choice.dex_id && normalOnly ? { normal_only: true } : {}) })
    }}>
      <div className="flex items-center gap-4">
        <div className="w-24 shrink-0" aria-hidden="true"><BinderWishArt key={choice.card_id || choice.dex_id} wish={choice} /></div>
        <div className="min-w-0 space-y-1">
          <p className="font-semibold text-text-primary">{wishTitle(t, { ...choice, normal_only: normalOnly, alternates: chosen.slice(1) })}</p>
          <p className="text-sm text-text-secondary">{group ? t('binderLayout.wishAcceptHelp') : choice.dex_id ? t(normalOnly ? 'binderLayout.wishNormalSpeciesHelp' : 'binderLayout.wishSpeciesHelp') : [choice.set_name, choice.number && `#${choice.number}`].filter(Boolean).join(' · ')}</p>
          <button type="button" className="btn-ghost min-h-11 px-3 text-sm" disabled={busy} onClick={startOver}>{t('binderLayout.wishChange')}</button>
        </div>
      </div>
      {choice.dex_id && <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-border p-3 text-sm">
        <input type="checkbox" className="h-4 w-4 shrink-0 accent-brand-red" checked={normalOnly} disabled={busy} onChange={event => setNormalOnly(event.target.checked)} />
        <span><span className="block font-semibold">{t('binderLayout.wishNormalOnly')}</span><span className="block text-xs text-text-secondary">{t('binderLayout.wishNormalHelp')}</span></span>
      </label>}
      {!choice.dex_id && <div className="space-y-3 rounded-xl border border-border p-3">
        {group ? <BinderWishChoices t={t} cards={chosen} busy={busy} onRemove={card => setChosen(chosen.filter(other => other !== card))} /> : <div>
          <p className="text-sm font-semibold">{t('binderLayout.wishAcceptMore')}</p>
          <p className="text-xs text-text-secondary">{t('binderLayout.wishAcceptHelp')}</p>
        </div>}
        <div className="flex flex-wrap gap-2">
          {otherPrintings.length > 0 && !tooMany && <button type="button" className="btn-secondary min-h-11 px-3 text-sm" disabled={busy} onClick={() => setChosen([...chosen, ...otherPrintings])}>{binderMessage(t, 'wishAddPrintings', { name: choice.name, count: otherPrintings.length })}</button>}
          <button type="button" className="btn-ghost min-h-11 px-3 text-sm" disabled={busy} onClick={startPicking}><Plus size={16} aria-hidden />{t('binderLayout.wishPickMore')}</button>
        </div>
        {otherPrintings.length > 0 && tooMany && <p className="text-xs text-text-secondary">{binderMessage(t, 'wishTooManyPrintings', { name: choice.name })}</p>}
      </div>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm"><span>{t('binderLayout.wishFinish')}</span><select className="select min-h-11 w-full" value={variant} disabled={busy} onChange={event => setVariant(event.target.value)}>
          <option value="">{t('binderLayout.wishAnyFinish')}</option>
          {finishes.map(value => <option key={value} value={value}>{value}</option>)}
        </select></label>
        <label className="space-y-1 text-sm"><span>{t('binderLayout.wishCondition')}</span><select className="select min-h-11 w-full" value={condition} disabled={busy} onChange={event => setCondition(event.target.value)}>
          <option value="">{t('binderLayout.wishAnyCondition')}</option>
          {CONDITIONS.map(value => <option key={value} value={value}>{value === 'Mint' ? value : binderMessage(t, 'wishOrBetter', { condition: value })}</option>)}
        </select></label>
      </div>
      {!choice.dex_id && <p className="text-xs text-text-secondary">{t(group ? 'binderLayout.wishGroupHelp' : 'binderLayout.wishWishlistHelp')}</p>}
      <div className="flex justify-end gap-2">
        {onCancel && <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={onCancel}>{t('common.cancel')}</button>}
        <button type="submit" className="btn-primary min-h-11" disabled={busy}><Heart size={16} aria-hidden />{t(wish ? 'common.save' : 'binderLayout.wishSave')}</button>
      </div>
    </form>
  }
  const option = (key, entry, title, detail) => {
    const added = picking ? isChosen(entry) : Boolean(wishlisted?.has(entry.card_id))
    // Chosen cards can be tapped off again; ones on the wishlist cannot.
    const blocked = picking ? !added && chosen.length >= MAX_CARDS || added && chosen.length === 1 : added
    return <button key={key} type="button" data-wish-option aria-pressed={picking ? added : undefined} disabled={busy || blocked} className="w-full rounded-lg p-1 text-left enabled:hover:bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red" onClick={() => pick(entry)}>
    <span className="pointer-events-none relative block rounded-lg border border-dashed border-brand-red/60 p-1"><BinderWishArt wish={entry} /><span className={`absolute right-0 top-0 grid h-6 w-6 place-items-center rounded-full ${added ? 'bg-green text-black' : 'bg-brand-red text-white'}`} aria-hidden="true">{added ? <Check size={14} /> : <Plus size={14} />}</span></span>
    <span className="mt-1 block truncate text-xs font-semibold text-text-primary">{title}</span>
    <span className="block truncate text-xs text-text-secondary">{detail}</span>
    {added && !picking && <span className="block text-xs font-semibold text-green">{t('wishlist.onWishlist')}</span>}
  </button>
  }
  return <div className="space-y-3">
    <div>
      <p className="font-semibold text-text-primary">{t(picking ? 'binderLayout.wishPickHeading' : onPickCard ? 'wishlist.addHeading' : 'binderLayout.wishHeading')}</p>
      <p className="text-sm text-text-secondary">{t(picking ? 'binderLayout.wishPickHelp' : onPickCard ? 'wishlist.addScope' : 'binderLayout.wishScope')}</p>
    </div>
    <input type="search" className="input min-h-11 w-full" aria-label={t('binderLayout.wishSearch')} placeholder={t('binderLayout.wishSearch')} value={search} onChange={event => setSearch(event.target.value)} />
    {query.length < 2 && <p className="py-6 text-center text-sm text-text-secondary">{t(onPickCard ? 'wishlist.addHelp' : 'binderLayout.wishHelp')}</p>}
    <div className="grid grid-cols-3 items-start gap-2 sm:grid-cols-4">
      {species.map(entry => option(`dex-${entry.dex_id}`, entry, wishTitle(t, entry), t('binderLayout.wishAnyPrint')))}
      {cards.map(card => option(card.id, fromCatalogue(card), card.name, (picking ? [card.number && `#${card.number}`, card.set_ref?.name || card.set_name, card.lang?.toUpperCase()] : [card.set_ref?.name || card.set_name, card.number && `#${card.number}`, card.lang?.toUpperCase()]).filter(Boolean).join(' · ')))}
    </div>
    {isFetching && <p role="status" className="text-center text-sm text-text-secondary">{t('common.loading')}</p>}
    {isError && <p role="alert" className="text-center text-sm text-brand-red">{t('binderLayout.wishSearchFailed')}</p>}
    {!isFetching && !isError && term.length >= 2 && term === search.trim() && !cards.length && !species.length && <p className="py-6 text-center text-sm text-text-secondary">{t('common.noResults')}</p>}
    {cards.length > 0 && cards.length < Number(catalogue?.total_count) && !isFetching && <button type="button" className="btn-ghost min-h-11 w-full justify-center" onClick={() => setLimit(limit + PAGE)}>{t('binderLayout.wishMore')}</button>}
    {picking && <div className="sticky bottom-0 z-10 flex items-center justify-between gap-3 border-t border-border bg-bg-surface py-3">
      <p className="text-xs text-text-secondary">{chosen.length >= MAX_CARDS && binderMessage(t, 'wishPickFull', { count: MAX_CARDS })}</p>
      <button type="button" className="btn-primary min-h-11 shrink-0" onClick={() => setPicking(false)}><Check size={16} aria-hidden />{binderMessage(t, 'wishPickDone', { count: chosen.length })}</button>
    </div>}
    {onCancel && !picking && <div className="flex justify-end"><button type="button" className="btn-ghost min-h-11" onClick={onCancel}>{t('common.cancel')}</button></div>}
  </div>
}
