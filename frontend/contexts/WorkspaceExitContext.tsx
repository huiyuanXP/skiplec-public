import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useNavigate, type NavigateOptions } from 'react-router-dom'

export type WorkspaceLeaveHandler = (action: () => void) => void

interface WorkspaceExitValue {
  leave: WorkspaceLeaveHandler
  register: (handler: WorkspaceLeaveHandler | null) => void
}

// Every exit from a workspace waits for the page that owns the editor to save. The layout owns
// the context so the shared app bar and the page both go through the registered handler.
const passThrough: WorkspaceLeaveHandler = (action) => action()

const WorkspaceExitContext = createContext<WorkspaceExitValue>({
  leave: passThrough,
  register: () => undefined,
})

export function WorkspaceExitProvider({ children }: { children: ReactNode }): JSX.Element {
  const handler = useRef<WorkspaceLeaveHandler | null>(null)
  const register = useCallback((next: WorkspaceLeaveHandler | null) => {
    handler.current = next
  }, [])
  const leave = useCallback<WorkspaceLeaveHandler>((action) => {
    ;(handler.current ?? passThrough)(action)
  }, [])
  const value = useMemo(() => ({ leave, register }), [leave, register])
  return <WorkspaceExitContext.Provider value={value}>{children}</WorkspaceExitContext.Provider>
}

export function useWorkspaceNavigation() {
  const { leave } = useContext(WorkspaceExitContext)
  const navigate = useNavigate()
  return {
    leave,
    navigate: (...args: [path: string, options?: NavigateOptions]) => leave(() => navigate(...args)),
  }
}

/** Register the current page's save-before-leave handler for the shared app bar. */
export function useRegisterWorkspaceExit(handler: WorkspaceLeaveHandler | null): void {
  const { register } = useContext(WorkspaceExitContext)
  useEffect(() => {
    register(handler)
    return () => register(null)
  }, [register, handler])
}
