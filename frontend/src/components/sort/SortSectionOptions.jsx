import { Toggle } from '../ui/SettingsControls'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

const SPECIAL_SUB_OPTIONS = [
  { key: 'ex', labelKey: 'sortCards.options.specialEx' },
  { key: 'rare', labelKey: 'sortCards.options.specialRare' },
  { key: 'art', labelKey: 'sortCards.options.specialArt' },
  { key: 'ace', labelKey: 'sortCards.options.specialAce' },
  { key: 'pikachu', labelKey: 'sortCards.options.specialPikachu' },
  { key: 'holo', labelKey: 'sortCards.options.specialHolo', descKey: 'sortCards.options.specialHoloDesc' },
]

function hasSectionPage(binders, section) {
  return (Array.isArray(binders) ? binders : []).some(binder => (
    Array.isArray(binder?.pages)
    && binder.pages.some(page => page?.section === section)
  ))
}

export default function SortSectionOptions({
  t,
  options,
  binders = [],
  boxName = '',
  saving = false,
  disabled = false,
  onChange,
}) {
  if (!options || typeof options !== 'object') return null
  const special = options.special && typeof options.special === 'object' ? options.special : {}
  const specialOn = special.enabled === true
  const characterOn = options.character === true || options.character?.enabled === true
  const regionalOn = options.regional === true || options.regional?.enabled === true
  const locked = saving || disabled
  const noSpecialPage = specialOn && !hasSectionPage(binders, 'special')
  const noCharacterPage = characterOn && !hasSectionPage(binders, 'character')
  const noRegionalPage = regionalOn && !hasSectionPage(binders, 'regional')

  return (
    <section className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-semibold text-text-primary">
            {t('sortCards.options.special')}
          </p>
          <p className="text-xs text-text-secondary">
            {t('sortCards.options.specialDesc')}
          </p>
        </div>
        <Toggle
          value={specialOn}
          onChange={value => onChange?.({ special: { enabled: value } })}
          label={t('sortCards.options.special')}
          disabled={locked}
        />
      </div>

      {specialOn && (
        <div className="space-y-2 border-t border-white/10 pt-3">
          {SPECIAL_SUB_OPTIONS.map(item => (
            <div key={item.key} className="flex items-start gap-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-semibold text-text-primary">
                  {t(item.labelKey)}
                </p>
                {item.descKey ? (
                  <p className="text-xs text-text-secondary">
                    {t(item.descKey)}
                  </p>
                ) : null}
              </div>
              <Toggle
                value={special[item.key] === true}
                onChange={value => onChange?.({ special: { [item.key]: value } })}
                label={t(item.labelKey)}
                disabled={locked}
              />
            </div>
          ))}
          {special.ex === true ? (
            <p className="text-xs text-text-muted">{t('sortCards.options.exNote')}</p>
          ) : null}
          {noSpecialPage ? (
            <p className="text-xs text-yellow">
              {fill(t('sortCards.options.noPages'), { box: boxName })}
            </p>
          ) : null}
        </div>
      )}

      <div className="flex items-start gap-3 border-t border-white/10 pt-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-semibold text-text-primary">
            {t('sortCards.options.character')}
          </p>
          <p className="text-xs text-text-secondary">
            {t('sortCards.options.characterDesc')}
          </p>
        </div>
        <Toggle
          value={characterOn}
          onChange={value => onChange?.({ character: value })}
          label={t('sortCards.options.character')}
          disabled={locked}
        />
      </div>
      {noCharacterPage ? (
        <p className="text-xs text-yellow">
          {fill(t('sortCards.options.noPages'), { box: boxName })}
        </p>
      ) : null}

      <div className="flex items-start gap-3 border-t border-white/10 pt-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-semibold text-text-primary">
            {t('sortCards.options.regional')}
          </p>
          <p className="text-xs text-text-secondary">
            {t('sortCards.options.regionalDesc')}
          </p>
        </div>
        <Toggle
          value={regionalOn}
          onChange={value => onChange?.({ regional: value })}
          label={t('sortCards.options.regional')}
          disabled={locked}
        />
      </div>
      {noRegionalPage ? (
        <p className="text-xs text-yellow">
          {fill(t('sortCards.options.noPages'), { box: boxName })}
        </p>
      ) : null}

      <p className="text-xs text-text-muted">{t('sortCards.options.note')}</p>
    </section>
  )
}
