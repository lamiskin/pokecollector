import { X } from 'lucide-react'
import BinderWishArt from './BinderWishArt'
import { binderMessage } from '../../utils/binderLayout'

// The number comes first: it tells versions apart where the line is cut short.
const detail = card => [card.number && `#${card.number}`, card.set_name].filter(Boolean).join(' · ')

/** The cards any one of which would fill a slot. `onRemove` lets them be left out. */
export default function BinderWishChoices({ t, cards, busy, onRemove }) {
  return <section className="space-y-2">
    <p className="text-sm font-semibold">{binderMessage(t, 'wishAccepted', { count: cards.length })}</p>
    <ul className="grid max-h-72 grid-cols-4 items-start gap-2 overflow-y-auto sm:grid-cols-6">
      {cards.map(card => <li key={card.card_id} data-wish-choice className="relative min-w-0">
        <span className="pointer-events-none block" aria-hidden="true"><BinderWishArt wish={card} /></span>
        <span className="mt-1 block truncate text-xs font-semibold text-text-primary">{card.name}</span>
        <span className="block truncate text-xs text-text-secondary" title={detail(card)}>{detail(card)}</span>
        {onRemove && <button type="button" disabled={busy} className="absolute right-0 top-0 grid h-11 w-11 place-items-start justify-items-end p-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-red" aria-label={`${binderMessage(t, 'wishLeaveOut', { name: card.name })} · ${detail(card)}`} onClick={() => onRemove(card)}>
          <span className="grid h-6 w-6 place-items-center rounded-full bg-bg-card text-text-primary shadow" aria-hidden="true"><X size={14} /></span>
        </button>}
      </li>)}
    </ul>
  </section>
}
