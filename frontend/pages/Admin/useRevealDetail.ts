import { useEffect, useRef, useState } from 'react'

/**
 * Below `xl` a detail pane sits under its list, so a pick brings it into view; `reveal` is only for user picks,
 * which keeps the default selection from moving the page.
 */
export function useRevealDetail<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  // A counter, so picking the already selected row reveals it too, and the scroll runs after the pane renders.
  const [picks, setPicks] = useState(0)

  useEffect(() => {
    if (!picks || window.matchMedia('(min-width: 1280px)').matches) return
    // The scroll container's CSS decides the motion, so the reduced motion preference holds.
    ref.current?.scrollIntoView({ block: 'start' })
  }, [picks])

  return { ref, reveal: () => setPicks((count) => count + 1) }
}
