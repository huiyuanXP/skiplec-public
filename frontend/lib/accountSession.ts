import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/**
 * The signed-in account, readable outside React: plugin state that outlives its components
 * drops with the account that produced it. `AuthProvider` is the only writer.
 */
let account: string | null = null
const listeners = new Set<() => void>()

export const accountSession: HostObservable<string | null> = {
  getSnapshot: () => account,
  subscribe: (listener) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}

export function setAccountSession(username: string | null): void {
  if (username === account) return
  account = username
  for (const listener of [...listeners]) listener()
}
