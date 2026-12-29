import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Play, X } from 'lucide-react'

import { getArtistsIndex, getSets } from '../api/client'
import { setOptions } from '../utils/findCardPrefill'

import { ScanDestinationField } from './CardScanner'
import { useSettings } from '../contexts/SettingsContext'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { CARD_VARIANTS } from '../utils/cardVariants'
import { formatSelectedCurrency } from '../utils/currencyFormatting'
import { ownedCueEnabled } from '../utils/ownedCue'
import { normalizeSetAside, setAsideEnabled } from '../utils/setAside'
import { DEFAULT_DUPLICATE_LEVEL } from '../utils/liveScanSetup'
import { SCAN_CONDITIONS } from '../utils/scanDefaults'

// How many artist names the set-aside filter suggests at once.
const ARTIST_SUGGESTIONS = 8

const OWNED_LEVEL_OPTIONS = [
  ['exact', 'liveScan.ownedExact'],
  ['reprint', 'liveScan.ownedReprint'],
  ['species', 'liveScan.ownedSpecies'],
]

const LANGUAGE_OPTIONS = [
  ['en', 'liveScan.languageEnglish'],
  ['ja', 'liveScan.languageJapanese'],
  ['mixed', 'liveScan.languageMixed'],
]

const DUPLICATE_OPTIONS = [
  ['off', 'liveScan.duplicatesOff'],
  ['exact', 'liveScan.duplicatesExact'],
  ['reprint', 'liveScan.duplicatesReprint'],
  ['species', 'liveScan.duplicatesSpecies'],
]

// A collapsible block of the setup sheet. The header always shows the title and
// a one-line summary of the values behind it; the fields open beneath it.
function SetupSection({ id, title, summary, open, onToggle, children }) {
  const panelId = `${id}-panel`
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-4">
      <button
        type="button"
        id={`${id}-toggle`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="min-w-0">
          <span className="block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">{title}</span>
          <span className="mt-1 line-clamp-2 text-sm text-text-muted">{summary}</span>
        </span>
        <ChevronDown size={16} aria-hidden className={`shrink-0 text-text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open ? (
        <div id={panelId} className="mt-3 space-y-4 border-t border-white/10 pt-3">{children}</div>
      ) : null}
    </div>
  )
}

// The start-of-session questions for Live scan. Every answer starts from what
// was used last time, so an unchanged session is one tap. `editing` reuses the
// sheet mid-session: the answers apply to the cards sent from then on.
export default function LiveScanSetup({ binders = [], initial, editing = false, onSubmit, onCancel, identityLanguages = null }) {
  const { t, currency, language } = useSettings()
  const [values, setValues] = useState(initial)
  const set = (field, value) => setValues(current => ({ ...current, [field]: value }))
  const owned = values.owned || { levels: [], scope: 'collection', binderIds: [] }
  const setOwned = patch => setValues(current => ({ ...current, owned: { ...owned, ...patch } }))
  const toggle = (list, value) => (list.includes(value) ? list.filter(entry => entry !== value) : [...list, value])

  // Both sections start closed each time the sheet opens. Alerts opens by itself
  // when the own-it cue is set to these lists but none is picked, so the warning
  // under the list picker is never hidden.
  const [defaultsOpen, setDefaultsOpen] = useState(false)
  const [alertsOpen, setAlertsOpen] = useState(() => (
    owned.scope === 'lists'
    && owned.levels.length > 0
    && !owned.binderIds.length
    && binders.some(binder => ['collection', 'physical_deck'].includes(binder.binder_type || 'collection'))
  ))

  // "Tell me to set it aside" (utils/setAside.js): worth over an amount, or by
  // these artists. Rules are OR'd; off by default. `change` may be a patch or a
  // function of the rules as they are now, and the result is normalised.
  const setAside = normalizeSetAside(values.setAside)
  const setSetAside = change => setValues(current => {
    const previous = normalizeSetAside(current.setAside)
    const patch = typeof change === 'function' ? change(previous) : change
    return { ...current, setAside: normalizeSetAside({ ...previous, ...patch }) }
  })
  // The amount as typed: "2." must not be rewritten while the collector types it.
  const [minText, setMinText] = useState(() => (setAside.minValue == null ? '' : String(setAside.minValue)))
  const [artistFilter, setArtistFilter] = useState('')
  const debouncedArtistFilter = useDebouncedValue(artistFilter.trim(), 200)
  // Artist names come from the same index as the Artists page, fetched only
  // once the Alerts section is open.
  const { data: artistIndex } = useQuery({
    queryKey: ['set-aside-artists', debouncedArtistFilter],
    queryFn: () => getArtistsIndex({
      q: debouncedArtistFilter || undefined,
      lang: 'all',
      sort_by: 'name',
      sort_order: 'asc',
      page_size: 200,
    }).then(r => r.data),
    enabled: alertsOpen,
    staleTime: 10 * 60 * 1000,
  })
  const chosenArtists = new Set(setAside.artists.map(name => name.toLowerCase()))
  const artistSuggestions = (Array.isArray(artistIndex?.artists) ? artistIndex.artists : [])
    .map(artist => artist?.name)
    .filter(name => typeof name === 'string' && name && !chosenArtists.has(name.toLowerCase()))
    .slice(0, ARTIST_SUGGESTIONS)
  const addArtist = name => {
    const trimmed = String(name || '').trim()
    if (!trimmed) return
    setSetAside(previous => ({ artists: [...previous.artists, trimmed] }))
    setArtistFilter('')
  }
  const removeArtist = name => setSetAside(previous => ({ artists: previous.artists.filter(entry => entry !== name) }))
  const onMinValueChange = text => {
    setMinText(text)
    setSetAside({ minValue: text.trim() === '' ? null : Number(text) })
  }
  const setAsideOn = setAsideEnabled(setAside)
  const setAsideSummary = setAsideOn
    ? [
      setAside.minValue != null
        ? t('liveScan.setAsideSummaryValue').replace('{amount}', formatSelectedCurrency(setAside.minValue, currency, 1, language))
        : null,
      setAside.artists.length === 1
        ? t('liveScan.setAsideSummaryArtist')
        : (setAside.artists.length > 1 ? t('liveScan.setAsideSummaryArtists').replace('{count}', String(setAside.artists.length)) : null),
    ].filter(Boolean).join(' · ')
    : t('liveScan.setAsideOff')
  // Copies are filed in collection binders and real decks; wish lists hold none.
  const ownedLists = binders.filter(binder => ['collection', 'physical_deck'].includes(binder.binder_type || 'collection'))
  // Optional set hint: "these are all from one set". The candidates of that set
  // lead after recognition (backend/services/scan_candidates.apply_set_hint).
  const setLang = values.lang === 'ja' ? 'ja' : 'en'
  const { data: sets = [] } = useQuery({
    queryKey: ['sets', 'live-scan', setLang],
    queryFn: () => getSets({ lang: setLang }).then(r => r.data),
    staleTime: 10 * 60 * 1000,
  })
  const [setFilter, setSetFilter] = useState('')
  const setChoices = useMemo(() => {
    const all = setOptions(sets, setLang)
    const needle = setFilter.trim().toLowerCase()
    const shown = needle ? all.filter(option => option.label.toLowerCase().includes(needle)) : all
    return values.setHint && !shown.some(option => option.value === values.setHint)
      ? [...all.filter(option => option.value === values.setHint), ...shown]
      : shown
  }, [sets, setLang, setFilter, values.setHint])

  // One-line summaries for the collapsed headers.
  const hintedSetName = values.setHint
    ? (setOptions(sets, setLang).find(option => option.value === values.setHint)?.label || values.setHintName || '')
    : ''
  const destinationName = binders.find(binder => String(binder.id) === String(values.binderId ?? ''))?.name || ''
  const defaultsSummary = [
    destinationName || t('liveScan.collectionOnly'),
    values.variant || t('liveScan.mixedFinish'),
    values.condition || t('liveScan.mixedCondition'),
    hintedSetName || t('liveScan.defaultsAnySet'),
  ].join(' · ')
  const ownedOn = ownedCueEnabled(owned)
  const alertsSummary = !ownedOn && !setAsideOn
    ? t('liveScan.alertsNone')
    : [
      ownedOn ? t('liveScan.alertsOwnedShort') : null,
      setAsideOn ? `${t('liveScan.alertsSetAsideShort')}: ${setAsideSummary}` : null,
    ].filter(Boolean).join(' · ')

  return (
    <form
      className="space-y-4 rounded-2xl border border-border bg-bg-surface p-4"
      onSubmit={event => {
        event.preventDefault()
        onSubmit(values)
      }}
    >
      <div>
        <h2 className="text-base font-semibold text-text-primary">{t(editing ? 'liveScan.editTitle' : 'liveScan.setupTitle')}</h2>
        <p className="mt-1 text-xs text-text-secondary">{t('liveScan.setupIntro')}</p>
      </div>

      <fieldset>
        <legend className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
          {t('liveScan.language')}
        </legend>
        <div className="flex flex-wrap gap-2" role="radiogroup">
          {LANGUAGE_OPTIONS.map(([value, key]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={values.lang === value}
              onClick={() => set('lang', value)}
              className={values.lang === value ? 'btn-primary-sm' : 'btn-ghost-sm'}
            >
              {t(key)}
            </button>
          ))}
        </div>
        {/* Only when this instance cannot name the chosen language live. */}
        {Array.isArray(identityLanguages) && values.lang !== 'mixed' && !identityLanguages.includes(values.lang) ? (
          <p className="mt-2 text-xs text-text-secondary">{t('liveScan.noNamingNote')}</p>
        ) : null}
      </fieldset>

      <SetupSection
        id="live-scan-defaults"
        title={t('liveScan.defaultsTitle')}
        summary={defaultsSummary}
        open={defaultsOpen}
        onToggle={() => setDefaultsOpen(open => !open)}
      >
        <ScanDestinationField
          id="live-scan-destination"
          binders={binders}
          value={values.binderId}
          onChange={value => set('binderId', value)}
        />

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('liveScan.finish')}
            </span>
            <select className="select w-full" value={values.variant} onChange={event => set('variant', event.target.value)}>
              <option value="">{t('liveScan.mixed')}</option>
              {CARD_VARIANTS.map(variant => <option key={variant} value={variant}>{variant}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('liveScan.condition')}
            </span>
            <select className="select w-full" value={values.condition} onChange={event => set('condition', event.target.value)}>
              <option value="">{t('liveScan.mixed')}</option>
              {SCAN_CONDITIONS.map(condition => <option key={condition} value={condition}>{condition}</option>)}
            </select>
          </label>
        </div>

        <label className="block">
          <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
            {t('liveScan.setHint')}
          </span>
          <input
            type="search"
            value={setFilter}
            onChange={event => setSetFilter(event.target.value)}
            placeholder={t('liveScan.setHintFilter')}
            className="input mb-2 w-full"
          />
          <select
            className="select w-full"
            value={values.setHint || ''}
            onChange={event => {
              const option = setChoices.find(entry => entry.value === event.target.value)
              setValues(current => ({ ...current, setHint: event.target.value, setHintName: option?.label || '' }))
            }}
          >
            <option value="">{t('liveScan.setHintNone')}</option>
            {setChoices.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <span className="mt-1 block text-xs text-text-muted">{t('liveScan.setHintNote')}</span>
        </label>
      </SetupSection>

      <SetupSection
        id="live-scan-alerts"
        title={t('liveScan.alertsTitle')}
        summary={alertsSummary}
        open={alertsOpen}
        onToggle={() => setAlertsOpen(open => !open)}
      >
        <p className="text-xs text-text-muted">{t('liveScan.alertsHint')}</p>

        <fieldset className="rounded-2xl border border-white/10 bg-white/[0.04] p-4">
          <legend className="sr-only">{t('liveScan.ownedTitle')}</legend>
          <p aria-hidden className="text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
            {t('liveScan.ownedTitle')}
          </p>
          <p className="mt-1 text-xs text-text-muted">{t('liveScan.ownedHint')}</p>
          <div className="mt-3 space-y-2">
            {OWNED_LEVEL_OPTIONS.map(([level, key]) => (
              <label key={level} className="flex cursor-pointer items-center gap-2 text-sm text-text-primary">
                <input
                  type="checkbox"
                  className="h-4 w-4 cursor-pointer accent-violet-500"
                  checked={owned.levels.includes(level)}
                  onChange={() => setOwned({ levels: toggle(owned.levels, level) })}
                />
                {t(key)}
              </label>
            ))}
          </div>
          {owned.levels.length ? (
            <div className="mt-3 border-t border-white/10 pt-3">
              <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('liveScan.ownedWhere')}>
                {[['collection', 'liveScan.ownedCollection'], ['lists', 'liveScan.ownedLists']].map(([scope, key]) => (
                  <button
                    key={scope}
                    type="button"
                    role="radio"
                    aria-checked={owned.scope === scope}
                    onClick={() => setOwned({ scope })}
                    className={owned.scope === scope ? 'btn-primary-sm' : 'btn-ghost-sm'}
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
              {owned.scope === 'lists' ? (
                ownedLists.length ? (
                  <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                    {ownedLists.map(binder => (
                      <label key={binder.id} className="flex cursor-pointer items-center gap-2 text-sm text-text-secondary">
                        <input
                          type="checkbox"
                          className="h-4 w-4 cursor-pointer accent-violet-500"
                          checked={owned.binderIds.includes(String(binder.id))}
                          onChange={() => setOwned({ binderIds: toggle(owned.binderIds, String(binder.id)) })}
                        />
                        <span className="truncate">{binder.name}</span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-text-muted">{t('liveScan.ownedNoLists')}</p>
                )
              ) : null}
              {owned.scope === 'lists' && ownedLists.length && !owned.binderIds.length ? (
                <p className="mt-2 text-xs text-text-muted">{t('liveScan.ownedPickList')}</p>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="rounded-2xl border border-white/10 bg-white/[0.04] p-4">
          <legend className="sr-only">{t('liveScan.setAsideTitle')}</legend>
          <p aria-hidden className="text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
            {t('liveScan.setAsideTitle')}
          </p>
          <p className="mt-1 text-xs text-text-muted">{t('liveScan.setAsideHint')}</p>
          <div className="mt-3 space-y-4">
            <label className="block">
              <span className="mb-1 block text-sm text-text-primary">{t('liveScan.setAsideMinValue')}</span>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                value={minText}
                onChange={event => onMinValueChange(event.target.value)}
                className="input w-full sm:w-48"
              />
              <span className="mt-1 block text-xs text-text-muted">{t('liveScan.setAsideMinValueHint')}</span>
            </label>
            <div>
              <label htmlFor="live-scan-set-aside-artist" className="mb-1 block text-sm text-text-primary">
                {t('liveScan.setAsideArtists')}
              </label>
              <input
                id="live-scan-set-aside-artist"
                type="search"
                value={artistFilter}
                placeholder={t('liveScan.setAsideArtistFilter')}
                onChange={event => setArtistFilter(event.target.value)}
                onKeyDown={event => {
                  // Enter adds the typed name rather than submitting the sheet.
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  addArtist(artistFilter)
                }}
                className="input mb-2 w-full"
              />
              {artistSuggestions.length ? (
                <ul className="mb-2 flex flex-wrap gap-1.5">
                  {artistSuggestions.map(name => (
                    <li key={name}>
                      <button type="button" className="btn-ghost-sm" onClick={() => addArtist(name)}>{name}</button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {setAside.artists.length ? (
                <ul className="flex flex-wrap gap-1.5">
                  {setAside.artists.map(name => (
                    <li key={name} className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] py-0.5 pl-2.5 pr-1 text-xs text-text-primary">
                      <span>{name}</span>
                      <button
                        type="button"
                        aria-label={t('liveScan.setAsideRemoveArtist').replace('{name}', name)}
                        onClick={() => removeArtist(name)}
                        className="rounded-full p-0.5 text-text-muted hover:text-text-primary"
                      >
                        <X size={12} aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="border-t border-white/10 pt-3">
              <label htmlFor="live-scan-set-aside-duplicates" className="block">
                <span className="mb-1 block text-sm text-text-primary">{t('liveScan.duplicatesLabel')}</span>
                <select
                  id="live-scan-set-aside-duplicates"
                  className="select w-full"
                  value={values.duplicates || DEFAULT_DUPLICATE_LEVEL}
                  onChange={event => set('duplicates', event.target.value)}
                >
                  {DUPLICATE_OPTIONS.map(([value, key]) => (
                    <option key={value} value={value}>{t(key)}</option>
                  ))}
                </select>
              </label>
              <span className="mt-1 block text-xs text-text-muted">{t('liveScan.duplicatesHint')}</span>
            </div>
          </div>
        </fieldset>
      </SetupSection>

      <div className="flex flex-wrap gap-2">
        <button type="submit" className="btn-primary flex items-center gap-2">
          {editing ? null : <Play size={16} aria-hidden />}
          {editing ? t('liveScan.save') : t('liveScan.start')}
        </button>
        {onCancel ? (
          <button type="button" className="btn-ghost" onClick={onCancel}>{t('liveScan.cancel')}</button>
        ) : null}
      </div>
    </form>
  )
}
