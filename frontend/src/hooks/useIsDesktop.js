import { useEffect, useState } from 'react'

// The desktop breakpoint matches the shared Modal: below this width the modal
// renders as a bottom Sheet, so the scan review uses its phone workspace there.
export const DESKTOP_MEDIA_QUERY = '(min-width: 1024px)'

function initialDesktop() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia(DESKTOP_MEDIA_QUERY).matches
}

export default function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(initialDesktop)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mediaQuery = window.matchMedia(DESKTOP_MEDIA_QUERY)
    const update = event => setIsDesktop(event.matches)
    setIsDesktop(mediaQuery.matches)
    mediaQuery.addEventListener('change', update)
    return () => mediaQuery.removeEventListener('change', update)
  }, [])

  return isDesktop
}
