import { createContext, useContext, useMemo, useSyncExternalStore } from 'react'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createVibeAgents } from './vibeAgents'
import { createVibeDocuments } from './vibeDocuments'

/** Everything of Vibe Study that outlives its components. The plugin creates and owns one. */
export function createVibeRuntime() {
  const agents = createVibeAgents()
  const documents = createVibeDocuments()
  return {
    agents,
    documents,
    /** The note was deleted: its runs stop and nothing more is asked for it. */
    forgetNote(taskId: string) {
      agents.cancelNote(taskId)
      documents.forgetNote(taskId)
    },
    /** Aborts every run and forgets every result: the account changed. */
    reset() {
      agents.reset()
      documents.reset()
    },
    /** The plugin is disabled. */
    dispose() {
      agents.close()
      documents.close()
    },
  }
}

export type VibeRuntime = ReturnType<typeof createVibeRuntime>

export const VibeRuntimeContext = createContext<VibeRuntime | null>(null)

export function useVibeRuntime(): VibeRuntime {
  const runtime = useContext(VibeRuntimeContext)
  if (!runtime) throw new Error('useVibeRuntime must be used within VibeRuntimeContext')
  return runtime
}

export function useObservable<S>(source: HostObservable<S>): S {
  return useSyncExternalStore(source.subscribe, source.getSnapshot)
}

/** The turns of one agent session. */
export function useAgentTurns(session: string) {
  const { agents } = useVibeRuntime()
  const source = useMemo(() => agents.open(session), [agents, session])
  return useObservable(source)
}

/** The retelling box open among these ids, restored when the panel returns. */
export function useOpenRetell(retellIds: readonly string[]) {
  const { documents } = useVibeRuntime()
  const open = useSyncExternalStore(documents.subscribe, () =>
    retellIds.find((id) => documents.openModeOf(id) !== null),
  )
  const mode = useSyncExternalStore(documents.subscribe, () => (open ? documents.openModeOf(open) : null))
  return open && mode ? { id: open, mode } : null
}
