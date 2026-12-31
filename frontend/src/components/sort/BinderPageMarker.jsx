import {
  ORDERED_SECTION, SORT_SECTION_COLORS, orderedRangeLabel, orderedSection,
  sortSectionLabel,
} from '../../utils/sortSections'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

export default function BinderPageMarker({
  t,
  binder,
  sections,
  selectedSection,
  onSelectSection,
  onTogglePage,
  onMarkAll,
  disabled = false,
}) {
  const layout = binder?.layout || null
  const pages = Array.isArray(binder?.pages) ? binder.pages : []
  if (!layout) return null
  const totalPockets = layout.rows * layout.columns
  const unmarkedCount = pages.filter(page => !page.section).length
  const sectionLabel = key => sortSectionLabel(t, key) || '–'
  const orderedInfo = orderedSection(binder)
  const orderedChip = orderedInfo ? orderedRangeLabel(orderedInfo) : ''

  return (
    <>
      <div className="space-y-2">
        <p className="text-[11px] font-black uppercase tracking-[0.18em] text-text-muted">
          {t('sortCards.sectionsLabel')}
        </p>
        <div className="grid grid-cols-2 min-[360px]:grid-cols-3 gap-1.5 sm:grid-cols-4" role="group" aria-label={t('sortCards.sectionsLabel')}>
          {sections.map(key => (
            <button
              key={key}
              type="button"
              aria-pressed={selectedSection === key}
              onClick={() => onSelectSection?.(key)}
              className={`flex min-h-11 min-w-0 items-center gap-1.5 rounded-xl border-2 px-1.5 py-1.5 text-left text-xs font-semibold transition-colors ${
                selectedSection === key
                  ? 'border-white bg-bg-elevated text-text-primary'
                  : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
              }`}
            >
              <span
                className="h-2.5 w-2.5 flex-shrink-0 rounded-sm"
                style={{ background: SORT_SECTION_COLORS[key] }}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 break-words leading-tight">{t(`sortCards.sections.${key}`)}</span>
            </button>
          ))}
        </div>
      </div>

      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h2 className="text-sm font-black uppercase tracking-[0.14em] text-text-primary">
            {t('sortCards.pagesHeading')}
          </h2>
          <span className="text-xs font-semibold text-text-muted">
            {fill(t('sortCards.marking'), { section: sectionLabel(selectedSection) })}
          </span>
        </div>
        <div className="grid grid-cols-5 gap-1.5 sm:grid-cols-8 lg:grid-cols-10">
          {pages.map(page => {
            const marked = Boolean(page.section)
            const color = marked ? SORT_SECTION_COLORS[page.section] : undefined
            const free = Math.max(0, totalPockets - page.placed - page.wished)
            const status = page.placed === 0 && page.wished === 0
              ? t('sortCards.empty')
              : free === 0
                ? t('sortCards.full')
                : fill(t('sortCards.free'), { count: free })
            const pageSectionText = marked
              ? (page.section === ORDERED_SECTION && orderedChip ? orderedChip : sectionLabel(page.section))
              : t('sortCards.unmarked')
            const ariaLabel = fill(t('sortCards.pageAria'), {
              page: page.page,
              section: pageSectionText,
              status,
            })
            return (
              <button
                key={page.page}
                type="button"
                aria-pressed={page.section === selectedSection}
                aria-label={ariaLabel}
                disabled={disabled}
                onClick={() => onTogglePage?.(page)}
                className={`flex min-h-[64px] min-w-0 flex-col items-center justify-center rounded-lg border px-1 py-1.5 text-center transition-colors disabled:opacity-50 ${
                  marked
                    ? 'border-solid'
                    : 'border-dashed border-border hover:border-text-muted'
                }`}
                style={marked ? {
                  borderColor: color,
                  backgroundColor: `${color}33`,
                } : undefined}
              >
                <span className="text-[17px] font-bold leading-tight text-text-primary">{page.page}</span>
                {marked && page.section === ORDERED_SECTION && orderedChip ? (
                  <span className="mt-0.5 max-w-full truncate rounded-full border border-border bg-bg-elevated px-1 text-[9px] leading-tight text-text-secondary">
                    {orderedChip}
                  </span>
                ) : (
                  <span className="w-full truncate text-[10px] leading-tight text-text-secondary">
                    {marked ? sectionLabel(page.section) : '–'}
                  </span>
                )}
                <span className="w-full truncate text-[10px] leading-tight text-text-muted">
                  {status}
                </span>
              </button>
            )
          })}
        </div>
        {unmarkedCount > 0 && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onMarkAll?.()}
            className="btn-ghost mt-1 min-h-11 w-full justify-center text-xs disabled:opacity-50"
          >
            {fill(t('sortCards.markAll'), {
              count: unmarkedCount,
              section: sectionLabel(selectedSection),
            })}
          </button>
        )}
        <p className="text-xs text-text-muted">{t('sortCards.tapAgain')}</p>
      </section>
    </>
  )
}
