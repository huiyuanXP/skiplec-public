function storageKey(username: string): string {
  return `skiplec.settings.collapsed:${encodeURIComponent(username)}`
}

function readCollapsed(key: string): Set<string> {
  const raw = window.localStorage.getItem(key)
  if (raw) {
    try {
      const items: unknown = JSON.parse(raw)
      if (Array.isArray(items) && items.every((item) => typeof item === 'string')) return new Set(items)
    } catch {
      // A damaged preference starts fresh on the next toggle.
    }
  }
  return new Set()
}

export function isSettingsItemCollapsed(username: string | undefined, itemId: string): boolean {
  if (!username) return false
  try {
    return readCollapsed(storageKey(username)).has(itemId)
  } catch {
    return false
  }
}

export function saveSettingsItemCollapsed(username: string | undefined, itemId: string, collapsed: boolean): void {
  if (!username) return
  try {
    const key = storageKey(username)
    // Merge with the latest choices made in other tabs.
    const items = readCollapsed(key)
    if (collapsed) items.add(itemId)
    else items.delete(itemId)
    window.localStorage.setItem(key, JSON.stringify([...items]))
  } catch {
    // The mounted section keeps its state when storage is unavailable.
  }
}
