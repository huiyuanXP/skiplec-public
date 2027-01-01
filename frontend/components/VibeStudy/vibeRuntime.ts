import { createContext, useContext, useMemo, useSyncExternalStore } from 'react'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createVibeAgents, type VibeAgents } from './vibeAgents'
import { createVibeDocuments } from './vibeDocuments'
import { retellSession } from './vibeSessions'

/** Everything of Vibe Study that outlives its components. The plugin creates and owns one. */
export function createVibeRuntime() {
  const documents = createVibeDocuments((id) => agents.cancel(retellSession(id)))
  const agents: VibeAgents = createVibeAgents((session, turn) => documents.stored(session, turn))
  let syncing: Promise<void> | undefined
  return {
    agents,
    /** All trees in this panel wait for the same list before starting a new turn. */
    sync() {
      syncing = agents.sync()
    },
    async whenSynced() {
      while (syncing) {
        const read = syncing
        await read
        if (syncing === read) syncing = undefined
      }
    },
    documents,
    /** The note was deleted: its runs stop and nothing more is asked for it. */
    forgetNote(taskId: string) {
      agents.forgetNote(taskId)
      documents.forgetNote(taskId)
    },
    /** The account changed. */
    reset() {
      syncing = undefined
      agents.reset()
      documents.reset()
    },
    /** The plugin is disabled. */
    dispose() {
      syncing = undefined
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

export function useAgentsSynced() {
  return useObservable(useVibeRuntime().agents.synced)
}

/** A restored turn opens its box even before there is a local draft. */
export function useOpenRetell(retellIds: readonly string[]) {
  const { agents, documents } = useVibeRuntime()
  const sources = retellIds.map((id) => agents.open(retellSession(id)))
  const index = useSyncExternalStore(
    (listener) => {
      const unsubscribe = sources.map((source) => source.subscribe(listener))
      return () => unsubscribe.forEach((stop) => stop())
    },
    () => sources.findIndex((source) => source.getSnapshot().length > 0),
  )
  const open = useSyncExternalStore(documents.subscribe, () =>
    retellIds.find((id) => documents.openModeOf(id) !== null),
  )
  const id = retellIds[index] ?? open
  const mode = useSyncExternalStore(documents.subscribe, () => (id ? documents.openModeOf(id) : null))
  const turn = useAgentTurns(retellSession(id ?? ''))[0]
  if (id && turn?.kind === 'retell') return { id, mode: turn.input.mode, target: turn.input.target }
  return id && mode ? { id, mode } : null
}
