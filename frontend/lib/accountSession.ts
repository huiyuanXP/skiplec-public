import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/**
 * The signed-in account, readable outside React: plugin state that outlives its components
 * drops with the account that produced it. `AuthProvider` is the only writer.
 */
let account: string | null = null
const listeners = new Set<() => void>()
const signOutListeners = new Set<() => void>()

/** Explicit sign-out gives plugins a chance to send requests with the departing account's token. */
export function onSignOut(listener: () => void): () => void {
  signOutListeners.add(listener)
  return () => signOutListeners.delete(listener)
}

export function announceSignOut(): void {
  for (const listener of [...signOutListeners]) listener()
}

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
