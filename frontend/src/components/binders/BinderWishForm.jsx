import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, Heart, Plus } from 'lucide-react'
import { getSpeciesDirectory, searchCards } from '../../api/client'
import { useSettings } from '../../contexts/SettingsContext'
import BinderWishArt from './BinderWishArt'
import BinderWishChoices from './BinderWishChoices'
import { acceptedCards, binderMessage, wishDetails, wishTitle } from '../../utils/binderLayout'
import { CARD_VARIANTS, getSelectableVariants } from '../../utils/cardVariants'
import { cardDexIds, speciesName } from '../../utils/species'
import { normalizeSearchText, textIncludes } from '../../utils/textSearch'

const PAGE = 24
// The server's limit for one slot.
const MAX_CARDS = 60
const fromCatalogue = card => ({ ...card, card_id: card.id, set_name: card.set_ref?.name || card.set_name })
// The lowest condition is left out: accepting it is the same as "any".
const CONDITIONS = ['Mint', 'NM', 'LP', 'MP']
// Presets that want a Pokémon rather than a card, and the rule each one saves.
const SPECIES_RULES = { any: null, normal: 'normal', special: 'special' }
// Used less, so they stay folded away until asked for.
const EXTRA_PRESETS = ['set', 'special']
const LAST_PRESET_KEY = 'pokecollector.binderWish.lastPreset'
// The wishlist keeps its own, as a wish there is more often for one exact card.
const WISHLIST_PRESET_KEY = 'pokecollector.wishlist.lastPreset'
const lastPreset = key => { try { return localStorage.getItem(key) } catch { return null } }
const rememberPreset = (key, preset) => { try { localStorage.setItem(key, preset) } catch { /* Only a convenience. */ } }
const presetOf = wish => wish.rule || (wish.dex_id ? 'any' : wish.alternates?.length ? 'pick' : 'only')

/**
 * Picks a card or a Pokémon, then a preset for what else would do. The last
 * preset saved is where the next one starts, when it fits the card. With
 * `forWishlist` the wish has no slot, and `wishlisted` holds the cards already
 * listed. With `onPickCard` it is only a card search, starting at
 * `initialSearch`: one tap picks a card, without presets or species.
 */
export default function BinderWishForm({ t, wish, busy, forWishlist = false, wishlisted, initialSearch = '', onPickCard, onSave, onCancel }) {
  const { settings } = useSettings()
  const [search, setSearch] = useState(initialSearch)
  const [term, setTerm] = useState(initialSearch.trim())
  const [limit, setLimit] = useState(PAGE)
  const presetKey = forWishlist ? WISHLIST_PRESET_KEY : LAST_PRESET_KEY
  // The species, or the cards any one of which will do. The first is shown.
  const [chosen, setChosen] = useState(() => !wish ? [] : wish.dex_id ? [wish] : acceptedCards(wish))
  const [picking, setPicking] = useState(false)
  const choice = chosen[0] || null
  const [variant, setVariant] = useState(wish?.variant || '')
  const [wantedPreset, setPreset] = useState(() => wish ? presetOf(wish) : null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [detailsOpen] = useState(Boolean(wish?.variant || wish?.condition))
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
  const isChosen = card => chosen.some(other => other.card_id === card.card_id)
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
    setChosen([option]); setVariant(''); setCondition(''); setPreset(lastPreset(presetKey))
  }
  const startPicking = () => { setSearch(choice.name); setTerm(choice.name); setLimit(PAGE); setPicking(true) }
  const donePicking = () => { setPreset(chosen.length > 1 ? 'pick' : 'only'); setPicking(false) }
  const startOver = () => { setChosen([]); setSearch(''); setTerm('') }

  if (choice && !picking) {
    const dexId = choice.dex_id || cardDexIds(choice)[0]
    const known = (Array.isArray(directory) ? directory : []).find(entry => entry.dex_id === dexId)
    const pokemon = dexId ? { dex_id: dexId, name: choice.dex_id ? choice.name : speciesName(known, settings.language) || choice.species_name || choice.name } : null
    const presets = choice.dex_id ? ['normal', 'any', 'special'] : ['only', 'name', ...(pokemon ? ['normal', 'any'] : []), 'pick', ...(pokemon ? ['set', 'special'] : [])]
    // A remembered preset may not suit this card, such as a Trainer.
    const preset = presets.includes(wantedPreset) ? wantedPreset : choice.dex_id ? 'any' : 'only'
    const forSpecies = preset in SPECIES_RULES
    const rule = forSpecies ? SPECIES_RULES[preset] : ['name', 'set'].includes(preset) ? preset : null
    const others = preset === 'pick' ? chosen.slice(1) : []
    const target = forSpecies ? { ...pokemon, rule } : { ...choice, rule, species_name: pokemon?.name, alternates: others }
    const cardDetail = [choice.set_name, choice.number && `#${choice.number}`].filter(Boolean).join(' · ')
    // An exact card on the wishlist has no finish or condition of its own.
    const exactCard = forWishlist && preset === 'only'
    const alreadyListed = exactCard && Boolean(wishlisted?.has(choice.card_id))
    const labels = {
      only: [t('binderLayout.wishOnly'), cardDetail],
      name: [binderMessage(t, 'wishPresetName', { name: choice.name }), t('binderLayout.wishPresetNameHelp')],
      normal: [binderMessage(t, 'wishAnyNormal', pokemon || {}), t('binderLayout.wishNormalHelp')],
      any: [binderMessage(t, 'wishAny', pokemon || {}), t('binderLayout.wishPresetAnyHelp')],
      pick: [t('binderLayout.wishPresetPick'), t('binderLayout.wishPresetPickHelp')],
      set: [binderMessage(t, 'wishAnyInSet', { name: pokemon?.name, set: choice.set_name || '' }), t('binderLayout.wishPresetSetHelp')],
      special: [binderMessage(t, 'wishAnySpecial', pokemon || {}), t('binderLayout.wishPresetSpecialHelp')],
    }
    const presetRow = value => <label key={value} data-wish-preset={value} className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2 text-sm ${preset === value ? 'border-brand-red bg-brand-red/15' : 'border-border hover:bg-bg-elevated'}`}>
      <input type="radio" name="wish-preset" className="h-4 w-4 shrink-0 accent-brand-red" value={value} checked={preset === value} disabled={busy} onChange={() => { setPreset(value); if (value === 'pick' && chosen.length < 2) startPicking() }} />
      <span className="min-w-0"><span className="block font-semibold text-text-primary">{labels[value][0]}</span><span className="block text-xs text-text-secondary">{labels[value][1]}</span></span>
    </label>
    const extras = presets.filter(value => EXTRA_PRESETS.includes(value))
    const showExtras = moreOpen || extras.includes(preset)
    const available = preset === 'only' && choice.card_id !== wish?.card_id ? getSelectableVariants(choice) : CARD_VARIANTS
    // A finish picked under a wider preset is never dropped without a word.
    const finishes = variant && !available.includes(variant) ? [...available, variant] : available
    return <form className="space-y-4" onSubmit={event => {
      event.preventDefault()
      // A hand-picked list belongs to one slot; it is no starting point for others.
      if (preset !== 'pick') rememberPreset(presetKey, preset)
      onSave({ card_id: forSpecies ? null : choice.card_id, dex_id: forSpecies ? pokemon.dex_id : null, variant: exactCard ? null : variant || null, condition: exactCard ? null : condition || null,
        ...(others.length ? { alternate_card_ids: others.map(card => card.card_id) } : {}), ...(rule ? { rule } : {}) })
    }}>
      <div className="flex items-center gap-4">
        <div className="w-20 shrink-0" aria-hidden="true"><BinderWishArt key={target.dex_id || target.card_id} wish={target} /></div>
        <div className="min-w-0 space-y-1">
          <p className="font-semibold text-text-primary" data-wish-title>{wishTitle(t, target)}</p>
          {!choice.dex_id && preset === 'only' && <p className="text-sm text-text-secondary">{cardDetail}</p>}
          <button type="button" className="btn-ghost min-h-11 px-3 text-sm" disabled={busy} onClick={startOver}>{t('binderLayout.wishChange')}</button>
        </div>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-semibold">{t('binderLayout.wishPresets')}</legend>
        {presets.filter(value => !EXTRA_PRESETS.includes(value)).map(presetRow)}
        {showExtras ? extras.map(presetRow) : extras.length > 0 && <button type="button" className="btn-ghost min-h-11 px-3 text-sm" aria-expanded="false" disabled={busy} onClick={() => setMoreOpen(true)}><Plus size={16} aria-hidden />{t('binderLayout.wishMorePresets')}</button>}
      </fieldset>
      {others.length > 0 && <div className="space-y-3 rounded-xl border border-border p-3">
        <BinderWishChoices t={t} cards={chosen} busy={busy} onRemove={card => { const left = chosen.filter(other => other !== card); setChosen(left); if (left.length < 2) setPreset('only') }} />
        <button type="button" className="btn-ghost min-h-11 px-3 text-sm" disabled={busy} onClick={startPicking}><Plus size={16} aria-hidden />{t('binderLayout.wishPickMore')}</button>
      </div>}
      {!exactCard && <details className="rounded-xl border border-border px-3 text-sm" open={detailsOpen}>
        <summary className="min-h-11 cursor-pointer py-3">{wishDetails(t, { variant, condition })}</summary>
        <div className="grid gap-3 pb-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm"><span>{t('binderLayout.wishFinish')}</span><select className="select min-h-11 w-full" value={variant} disabled={busy} onChange={event => setVariant(event.target.value)}>
            <option value="">{t('binderLayout.wishAnyFinish')}</option>
            {finishes.map(value => <option key={value} value={value}>{value}</option>)}
          </select></label>
          <label className="space-y-1 text-sm"><span>{t('binderLayout.wishCondition')}</span><select className="select min-h-11 w-full" value={condition} disabled={busy} onChange={event => setCondition(event.target.value)}>
            <option value="">{t('binderLayout.wishAnyCondition')}</option>
            {CONDITIONS.map(value => <option key={value} value={value}>{value === 'Mint' ? value : binderMessage(t, 'wishOrBetter', { condition: value })}</option>)}
          </select></label>
        </div>
      </details>}
      <p className={`text-xs ${alreadyListed ? 'font-semibold text-green' : 'text-text-secondary'}`}>{forWishlist
        ? t(alreadyListed ? 'wishlist.onWishlist' : exactCard ? 'wishlist.exactHelp' : 'wishlist.openHelp')
        : t(preset === 'only' ? 'binderLayout.wishWishlistHelp' : 'binderLayout.wishGroupHelp')}</p>
      <div className="sticky bottom-0 z-10 flex justify-end gap-2 border-t border-border bg-bg-surface py-3">
        {onCancel && <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={onCancel}>{t('common.cancel')}</button>}
        <button type="submit" className="btn-primary min-h-11" disabled={busy || alreadyListed}><Heart size={16} aria-hidden />{t(wish ? 'common.save' : forWishlist ? 'binderTypes.addToWishlist' : 'binderLayout.wishSave')}</button>
      </div>
    </form>
  }
  const option = (key, entry, title, detail) => {
    const added = picking ? isChosen(entry) : Boolean(wishlisted?.has(entry.card_id))
    // A listed card stays open to a wider wish, such as any printing of it.
    const blocked = picking && (added ? chosen.length === 1 : chosen.length >= MAX_CARDS)
    return <button key={key} type="button" data-wish-option aria-pressed={picking ? added : undefined} disabled={busy || blocked} className="w-full rounded-lg p-1 text-left enabled:hover:bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red" onClick={() => pick(entry)}>
    <span className="pointer-events-none relative block rounded-lg border border-dashed border-brand-red/60 p-1"><BinderWishArt wish={entry} /><span className={`absolute right-0 top-0 grid h-6 w-6 place-items-center rounded-full ${added ? 'bg-green text-black' : 'bg-brand-red text-white'}`} aria-hidden="true">{added ? <Check size={14} /> : <Plus size={14} />}</span></span>
    <span className="mt-1 block truncate text-xs font-semibold text-text-primary">{title}</span>
    <span className="block truncate text-xs text-text-secondary">{detail}</span>
    {added && !picking && <span className="block text-xs font-semibold text-green">{t('wishlist.onWishlist')}</span>}
  </button>
  }
  return <div className="space-y-3">
    <div>
      <p className="font-semibold text-text-primary">{t(picking ? 'binderLayout.wishPickHeading' : onPickCard ? 'wishlist.gotHeading' : forWishlist ? 'wishlist.addHeading' : 'binderLayout.wishHeading')}</p>
      <p className="text-sm text-text-secondary">{t(picking ? 'binderLayout.wishPickHelp' : onPickCard ? 'wishlist.gotHelp' : forWishlist ? 'wishlist.addScope' : 'binderLayout.wishScope')}</p>
    </div>
    <input type="search" className="input min-h-11 w-full" aria-label={t('binderLayout.wishSearch')} placeholder={t('binderLayout.wishSearch')} value={search} onChange={event => setSearch(event.target.value)} />
    {query.length < 2 && <p className="py-6 text-center text-sm text-text-secondary">{t(onPickCard ? 'wishlist.gotSearch' : 'binderLayout.wishHelp')}</p>}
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
      <button type="button" className="btn-primary min-h-11 shrink-0" onClick={donePicking}><Check size={16} aria-hidden />{binderMessage(t, 'wishPickDone', { count: chosen.length })}</button>
    </div>}
    {onCancel && !picking && <div className="flex justify-end"><button type="button" className="btn-ghost min-h-11" onClick={onCancel}>{t('common.cancel')}</button></div>}
  </div>
}
