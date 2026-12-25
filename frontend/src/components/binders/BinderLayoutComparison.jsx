import { useState } from 'react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import BinderMiniGrid from './BinderMiniGrid'
import { binderMessage, visibleBinderPages } from '../../utils/binderLayout'

function MiniPage({ number, layout, placements, entries, leaving, t }) {
  const count = placements.filter(p => p.page === number).length
  return <div className="binder-mini-page">
    <p className="mb-1 text-xs text-text-secondary">{binderMessage(t, 'page', { page: number })} · {count} / {layout.rows * layout.columns}</p>
    <BinderMiniGrid number={number} layout={layout} placements={placements} entries={entries} leaving={leaving} />
  </div>
}

function Side({ title, count, layout, page, last, absent, t, ...rest }) {
  return <div className="min-w-0 space-y-2" role="group" aria-label={title}>
    <p className="flex flex-wrap items-baseline justify-between gap-2 text-sm font-semibold">{title}<span className="text-xs font-normal text-text-secondary">{binderMessage(t, 'previewTrayCount', { count })}</span></p>
    {!layout ? <p className="binder-empty-state">{t('binderLayout.previewNoPages')}</p>
      : <div className="grid grid-cols-2 gap-2">{visibleBinderPages(page, last, true, layout.first_page_single).map(number => number > layout.page_count
        ? <p key={number} className="binder-empty-state">{binderMessage(t, absent, { page: number })}</p>
        : <MiniPage key={number} number={number} layout={layout} t={t} {...rest} />)}</div>}
  </div>
}

// Draws the server's own preview: the affected ids decide which cards leave, so
// the picture can never promise something the save would not do.
export default function BinderLayoutComparison({ snapshot, preview, after, t }) {
  const before = snapshot.layout
  const placements = snapshot.placements || []
  const leaving = new Set(preview.affected.map(p => p.id))
  const staying = placements.filter(p => !leaving.has(p.id))
  const entries = new Map((snapshot.entries || []).map(entry => [entry.binder_card_id, entry]))
  const last = Math.max(before?.page_count || 1, after?.page_count || 1)
  // Open on the first page that loses a card, so a shorter binder shows its loss.
  const [page, setPage] = useState(() => preview.affected.length ? Math.min(...preview.affected.map(p => p.page)) : 1)
  // Both sides cover the longer binder, so added and removed pages show as such.
  const shown = visibleBinderPages(page, last, true, Boolean((after || before)?.first_page_single))
  return <section className="space-y-3" aria-label={t('binderLayout.beforeAfter')}>
    <div className="grid gap-4 sm:grid-cols-2">
      <Side title={t('binderLayout.previewNow')} count={snapshot.unplaced_count} layout={before} page={page} last={last} absent="previewPageAdded" placements={placements} entries={entries} leaving={leaving} t={t} />
      <Side title={t('binderLayout.previewAfter')} count={snapshot.unplaced_count + leaving.size} layout={after} page={page} last={last} absent="previewPageRemoved" placements={staying} entries={entries} leaving={new Set()} t={t} />
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-xs text-text-secondary">{leaving.size > 0 && t('binderLayout.previewLegend')}</p>
      <div className="flex items-center gap-2">
        <button type="button" className="btn-ghost min-h-11 min-w-11 justify-center px-0" aria-label={t('binderLayout.previous')} disabled={shown[0] <= 1} onClick={() => setPage(shown[0] - 1)}><ArrowLeft size={16} aria-hidden /></button>
        <span className="text-xs tabular-nums text-text-secondary" aria-live="polite">{shown.join('–')} / {last}</span>
        <button type="button" className="btn-ghost min-h-11 min-w-11 justify-center px-0" aria-label={t('binderLayout.next')} disabled={shown.at(-1) >= last} onClick={() => setPage(shown.at(-1) + 1)}><ArrowRight size={16} aria-hidden /></button>
      </div>
    </div>
  </section>
}
