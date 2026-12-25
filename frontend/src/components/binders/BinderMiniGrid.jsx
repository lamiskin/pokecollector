import { Heart } from 'lucide-react'
import Artwork from './BinderArtwork'

const NONE = new Set()

// One page in miniature, gaps included. Decorative: the caller names the page.
export default function BinderMiniGrid({ number, layout, placements, entries, leaving = NONE, wishes = [], readOnly }) {
  const occupied = new Map(placements.filter(p => p.page === number).map(p => [p.slot, p]))
  const wanted = new Set(wishes.filter(w => w.page === number).map(w => w.slot))
  return <span className="grid gap-1" style={{ gridTemplateColumns: `repeat(${layout.columns}, minmax(0,1fr))` }} aria-hidden="true">
    {Array.from({ length: layout.rows * layout.columns }, (_, index) => {
      const placement = occupied.get(index + 1)
      const entry = placement && entries.get(placement.binder_card_id)
      return <span key={index} data-mini-slot={placement ? 'card' : wanted.has(index + 1) ? 'wanted' : 'empty'} className={`binder-mini-slot block ${placement && leaving.has(placement.id) ? 'binder-mini-slot-leaving' : ''}`}>{entry && <Artwork entry={entry} readOnly={readOnly} plain />}{!placement && wanted.has(index + 1) && <Heart className="binder-mini-heart" />}</span>
    })}
  </span>
}
