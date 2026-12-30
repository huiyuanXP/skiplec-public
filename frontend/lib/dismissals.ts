const dismissedInMemory = new Set<string>()

export function isDismissed(key: string) {
  if (dismissedInMemory.has(key)) return true
  for (const storage of ['localStorage', 'sessionStorage'] as const) {
    try {
      if (window[storage].getItem(key)) return true
    } catch {
      // Privacy settings can restrict each store independently.
    }
  }
  return false
}

export function rememberDismissal(key: string) {
  for (const storage of ['localStorage', 'sessionStorage'] as const) {
    try {
      window[storage].setItem(key, '1')
      return
    } catch {
      // Keep the choice for this session when persistent storage is full or disabled.
    }
  }
  dismissedInMemory.add(key)
}
