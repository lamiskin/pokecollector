import { useState } from 'react'
import Artwork from './BinderArtwork'
import { speciesSpriteUrl } from '../../utils/species'

// The picture of something wanted: the catalogue card, or the Pokémon itself
// when any of its cards will do. Never the owner's photo, as nothing is owned.
export default function BinderWishArt({ wish }) {
  const [failed, setFailed] = useState(false)
  if (!wish.dex_id) return <Artwork entry={{ ...wish, variant: undefined }} readOnly plain />
  return <span className="binder-wish-species">
    {!failed && <img src={speciesSpriteUrl(wish.dex_id)} alt="" loading="lazy" onError={() => setFailed(true)} />}
    <span className="binder-wish-name">{wish.name}</span>
  </span>
}
