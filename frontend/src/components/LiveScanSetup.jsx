import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Play } from 'lucide-react'

import { getSets } from '../api/client'
import { setOptions } from '../utils/findCardPrefill'

import { ScanDestinationField } from './CardScanner'
import { useSettings } from '../contexts/SettingsContext'
import { CARD_VARIANTS } from '../utils/cardVariants'
import { SCAN_CONDITIONS } from '../utils/scanDefaults'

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

// The start-of-session questions for Live scan. Every answer starts from what
// was used last time, so an unchanged session is one tap. `editing` reuses the
// sheet mid-session: the answers apply to the cards sent from then on.
export default function LiveScanSetup({ binders = [], initial, editing = false, onSubmit, onCancel, identityLanguages = null }) {
  const { t } = useSettings()
  const [values, setValues] = useState(initial)
  const set = (field, value) => setValues(current => ({ ...current, [field]: value }))
  const owned = values.owned || { levels: [], scope: 'collection', binderIds: [] }
  const setOwned = patch => setValues(current => ({ ...current, owned: { ...owned, ...patch } }))
  const toggle = (list, value) => (list.includes(value) ? list.filter(entry => entry !== value) : [...list, value])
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
