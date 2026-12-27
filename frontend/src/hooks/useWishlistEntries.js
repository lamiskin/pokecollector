import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getBinderWishes, getOpenWishes, getWishlist } from '../api/client'
import { wishlistEntries } from '../utils/wishlistEntries'

const NONE = []

/** Everything the owner wants, as one list. */
export function useWishlistEntries() {
  const cards = useQuery({ queryKey: ['wishlist'], queryFn: () => getWishlist().then(r => r.data) })
  const slots = useQuery({ queryKey: ['binder-wishes'], queryFn: getBinderWishes, staleTime: 0 })
  const open = useQuery({ queryKey: ['open-wishes'], queryFn: getOpenWishes })
  const entries = useMemo(() => wishlistEntries(cards.data, slots.data, open.data), [cards.data, slots.data, open.data])
  return {
    entries,
    items: Array.isArray(cards.data) ? cards.data : NONE,
    slotWishes: Array.isArray(slots.data) ? slots.data : NONE,
    isLoading: cards.isLoading || slots.isLoading || open.isLoading,
    incomplete: [cards, slots, open].some(query => query.isError && !query.data),
  }
}
