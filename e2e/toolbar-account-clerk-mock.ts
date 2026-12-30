import { createElement, Fragment, useSyncExternalStore, type ReactNode } from 'react'

type Session = { id: string; getToken: () => Promise<string> }
type State = { signedIn: boolean; session: Session | null }

const SESSION_KEY = 'smoke.clerk.session'
const listeners = new Set<() => void>()

function tokenSession(token: string): Session {
  return { id: `session-${token}`, getToken: async () => token }
}

function storedToken(): string | null {
  try {
    return window.sessionStorage.getItem(SESSION_KEY)
  } catch {
    return null
  }
}

function storeToken(token: string | null): void {
  try {
    if (token) window.sessionStorage.setItem(SESSION_KEY, token)
    else window.sessionStorage.removeItem(SESSION_KEY)
  } catch {
    // Session storage is available in the smoke browser context.
  }
}

let state: State = {
  signedIn: true,
  session: tokenSession(storedToken() ?? 'clerk-alice'),
}

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): State {
  return state
}

export function ClerkProvider({ children }: { children?: ReactNode }): JSX.Element {
  return createElement(Fragment, null, children)
}

export function useAuth(): { isLoaded: boolean; isSignedIn: boolean } {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return { isLoaded: true, isSignedIn: current.signedIn }
}

export function useSession(): { session: Session | null } {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return { session: current.session }
}

export function useClerk(): { signOut: () => Promise<void> } {
  return {
    signOut: async () => {
      storeToken(null)
      state = { signedIn: false, session: null }
      emit()
    },
  }
}

export function SignIn(): null {
  return null
}

export function SignUp(): null {
  return null
}

const testApi = {
  signIn(clerkToken: string): void {
    storeToken(clerkToken)
    state = { signedIn: true, session: tokenSession(clerkToken) }
    emit()
  },
}

;(window as unknown as { __toolbarTestClerk: typeof testApi }).__toolbarTestClerk = testApi
