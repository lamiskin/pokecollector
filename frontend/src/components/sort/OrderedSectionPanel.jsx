import { ORDERED_DEX_MAX, ORDERED_DEX_MIN, ORDERED_LABEL_MAX, normalizeOrderedRange } from '../../utils/sortSections'

export default function OrderedSectionPanel({ t, value, onChange, disabled = false }) {
  const label = value?.label ?? ''
  const from = value?.from ?? ''
  const to = value?.to ?? ''
  const range = normalizeOrderedRange(from, to)
  const inputClass = 'w-full rounded-xl border border-border bg-bg-elevated px-3 py-2 text-sm text-text-primary disabled:opacity-50'

  return (
    <section
      className="space-y-3 rounded-2xl border border-border bg-bg-card p-4"
      aria-label={t('sortCards.orderedPanel.title')}
    >
      <div className="space-y-1">
        <h2 className="text-sm font-black uppercase tracking-[0.14em] text-text-primary">
          {t('sortCards.orderedPanel.title')}
        </h2>
        <p className="text-xs text-text-secondary">{t('sortCards.orderedPanel.hint')}</p>
      </div>
      <label className="block space-y-1 text-xs font-semibold text-text-secondary">
        <span>{t('sortCards.orderedPanel.label')}</span>
        <input
          type="text"
          value={label}
          maxLength={ORDERED_LABEL_MAX}
          disabled={disabled}
          placeholder={t('sortCards.orderedPanel.labelPlaceholder')}
          onChange={event => onChange?.({ label: event.target.value })}
          className={inputClass}
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1 text-xs font-semibold text-text-secondary">
          <span>{t('sortCards.orderedPanel.from')}</span>
          <input
            type="number"
            inputMode="numeric"
            min={ORDERED_DEX_MIN}
            max={ORDERED_DEX_MAX}
            value={from}
            disabled={disabled}
            onChange={event => onChange?.({ from: event.target.value })}
            className={inputClass}
          />
        </label>
        <label className="block space-y-1 text-xs font-semibold text-text-secondary">
          <span>{t('sortCards.orderedPanel.to')}</span>
          <input
            type="number"
            inputMode="numeric"
            min={ORDERED_DEX_MIN}
            max={ORDERED_DEX_MAX}
            value={to}
            disabled={disabled}
            onChange={event => onChange?.({ to: event.target.value })}
            className={inputClass}
          />
        </label>
      </div>
      {range ? (
        <p className="inline-flex rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-[11px] font-semibold text-text-secondary">
          {t('sortCards.orderedPanel.rangeChip')}: {range[0]}–{range[1]}
        </p>
      ) : (
        <p className="text-xs text-text-muted">{t('sortCards.orderedPanel.invalid')}</p>
      )}
    </section>
  )
}
