import { useEffect } from 'react'
import { apiService } from '../services/api'

const FOCUS_COOLDOWN_MS = 30_000

/** Prewarm on resumed focus without polling or changing the current document. */
export function useDatabaseWarmup(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let lastWarmAt = -Infinity

    const onFocus = () => {
      const now = Date.now()
      if (document.visibilityState !== 'visible' || now - lastWarmAt < FOCUS_COOLDOWN_MS) return
      lastWarmAt = now
      void apiService.warmDatabase().catch(() => undefined)
    }

    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [enabled])
}
