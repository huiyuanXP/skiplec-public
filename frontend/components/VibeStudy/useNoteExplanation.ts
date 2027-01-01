import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExplanationDraft } from '../../../agents/vibeStudy/format.ts'
import type { SourceFailure } from '../../hooks/useReadingSource'
import type { ChatAgentStep } from '../../services/api'
import type { VibeExplanation } from '../../services/api/vibeStudyApi'
import type { AgentTurn, VibeRunContext } from './vibeAgents'
import { explainSession } from './vibeSessions'
import { useAgentsSynced, useAgentTurns, useObservable, useVibeRuntime } from './vibeRuntime'

export interface NoteExplanationState {
  /** The stored explanation is being read. */
  loading: boolean
  explanation: VibeExplanation | null
  generating: boolean
  /** The reply as far as it has streamed. */
  draft: ExplanationDraft | null
  steps: ReadonlyArray<ChatAgentStep>
  error: string | null
  /** The saved choice a retry of the failed generation runs with; null when there is none. */
  retryContext: VibeRunContext | null
  /** Why the stored explanation could not be read; a retry reads it again. */
  readFailure: SourceFailure | null
  /** Why the server could not store the generated explanation. */
  saveError: string | null
  /** A save is on its way. */
  saving: boolean
  /** The explanation is not stored yet, or storing it failed. */
  unsaved: boolean
  generate: () => void
  stop: () => void
  /** Sends the unsaved explanation again. */
  retrySave: () => void
  /** Returns the Trash id, or null for a discarded turn. */
  deleteExplanation: () => Promise<string | null>
  /** Reads the stored explanation again, for example after restoring it from the trash. */
  reload: () => Promise<void>
}

const NO_STEPS: ReadonlyArray<ChatAgentStep> = []

export function useNoteExplanation(
  taskId: string,
  context: VibeRunContext | null,
  readAttempt = 0,
): NoteExplanationState {
  const { agents, documents } = useVibeRuntime()
  const session = explainSession(taskId)
  const doc = useObservable(useMemo(() => documents.explanation(taskId), [documents, taskId]))
  const turn = useAgentTurns(session)[0] as AgentTurn<'explain'> | undefined
  const synced = useAgentsSynced()
  const contextRef = useRef(context)
  contextRef.current = context
  const seenReadAttempt = useRef(readAttempt)

  useEffect(() => {
    void documents.loadExplanation(taskId)
  }, [documents, taskId])

  useEffect(() => {
    // An attempt made while a read is still on its way counts once that read has landed.
    if (seenReadAttempt.current === readAttempt || doc.loading) return
    seenReadAttempt.current = readAttempt
    if (doc.readFailure) void documents.loadExplanation(taskId)
  }, [documents, taskId, readAttempt, doc.loading, doc.readFailure])

  const generate = useCallback(() => {
    const failed = turn?.error && !turn.unsaved ? turn.context : null
    agents.prompt(explainSession(taskId), {
      id: 'explain',
      lock: 'explain',
      kind: 'explain',
      context: failed ?? contextRef.current,
      input: {},
    })
  }, [agents, taskId, turn])

  const stop = useCallback(() => agents.cancel(explainSession(taskId)), [agents, taskId])

  const deleteExplanation = useCallback(async () => {
    const unsaved = agents.open(session).getSnapshot()[0]?.unsaved
    agents.cancel(session)
    return unsaved ? null : documents.deleteExplanation(taskId)
  }, [agents, documents, session, taskId])

  const reload = useCallback(() => documents.loadExplanation(taskId), [documents, taskId])
  // Retrying replaces this snapshot on failure and removes it on success.
  const [retrying, setRetrying] = useState<AgentTurn<'explain'>>()
  const retrySave = useCallback(() => {
    if (!turn?.unsaved) return
    setRetrying(turn)
    agents.save(session, turn.id)
  }, [agents, session, turn])
  const readFailure = useMemo<SourceFailure | null>(
    () =>
      doc.readFailure
        ? {
            cause: doc.readFailure.cause,
            retry: () => {
              void reload()
            },
          }
        : null,
    [doc.readFailure, reload],
  )

  const unsaved = turn?.unsaved ?? false
  const retryContext = turn?.error && !unsaved ? turn.context : null
  const output = unsaved ? turn?.output : null
  const createdAt = useMemo(() => (output ? new Date().toISOString() : ''), [output])
  const explanation = output
    ? { ...output, created_at: createdAt, stale: false, previous: doc.explanation }
    : doc.explanation
  const generating = !!turn && !turn.error && !unsaved
  return {
    loading: !synced || (!generating && !explanation && doc.loading),
    explanation,
    generating,
    draft: turn?.draft ?? null,
    steps: turn?.steps ?? NO_STEPS,
    error: unsaved ? null : turn ? turn.error : doc.error,
    retryContext,
    readFailure,
    saveError: unsaved ? (turn?.error ?? null) : null,
    saving: unsaved && retrying === turn,
    unsaved,
    generate,
    stop,
    retrySave,
    deleteExplanation,
    reload,
  }
}
