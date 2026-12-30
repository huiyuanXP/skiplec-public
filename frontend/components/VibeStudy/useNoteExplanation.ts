import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExplanationDraft } from '../../agents/vibeStudy/format'
import type { VibeRunContext } from '../../agents/vibeStudy/runVibeAgent'
import type { SourceFailure } from '../../hooks/useReadingSource'
import type { ChatAgentStep } from '../../services/api'
import type { VibeExplanation } from '../../services/api/vibeStudyApi'
import type { AgentTurn } from './vibeAgents'
import { explainSession } from './vibeDocuments'
import { useAgentTurns, useObservable, useVibeRuntime } from './vibeRuntime'

export interface NoteExplanationState {
  /** The stored explanation is being read. */
  loading: boolean
  explanation: VibeExplanation | null
  generating: boolean
  /** The reply as far as it has streamed. */
  draft: ExplanationDraft | null
  steps: ReadonlyArray<ChatAgentStep>
  error: string | null
  /** Why the stored explanation could not be read; a retry reads it again. */
  readFailure: SourceFailure | null
  /** Why the explanation shown is not stored, so it lasts only for this session. */
  saveError: string | null
  /** A save is on its way. */
  saving: boolean
  /** The explanation is not stored yet, or storing it failed. */
  unsaved: boolean
  generate: () => void
  stop: () => void
  /** Sends the unsaved explanation again. */
  retrySave: () => void
  /** Clears the explanation from the panel. Resolves the Trash delete id, or null when this session held it only. */
  deleteExplanation: () => Promise<string | null>
  /** Reads the stored explanation again, for example after restoring it from the trash. */
  reload: () => Promise<void>
}

const NO_STEPS: ReadonlyArray<ChatAgentStep> = []

/**
 * The visual explanation of one note: the stored one is read when the note opens and shown
 * without any model call; `generate` writes a new one through the pi Agent and stores it.
 * The run belongs to the Vibe Study runtime, so it goes on while the panel is away.
 */
export function useNoteExplanation(
  taskId: string,
  context: VibeRunContext | null,
  readAttempt = 0,
): NoteExplanationState {
  const { agents, documents } = useVibeRuntime()
  const session = explainSession(taskId)
  const doc = useObservable(useMemo(() => documents.explanation(taskId), [documents, taskId]))
  const turn = useAgentTurns(session)[0] as AgentTurn<'explain'> | undefined
  const [readyFor, setReadyFor] = useState<string | null>(null)
  const contextRef = useRef(context)
  contextRef.current = context
  const seenReadAttempt = useRef(readAttempt)

  useEffect(() => {
    const held = documents.explanation(taskId).getSnapshot()
    const running = agents.open(explainSession(taskId)).getSnapshot().some((item) => !item.error)
    // A run in flight, or a result on its way or unsaved, is newer than anything the server holds.
    if (!(running || held.saving || held.saveError)) void documents.loadExplanation(taskId)
    setReadyFor(taskId)
  }, [agents, documents, taskId])

  useEffect(() => {
    // An attempt made while a read is still on its way counts once that read has landed.
    if (seenReadAttempt.current === readAttempt || doc.loading) return
    seenReadAttempt.current = readAttempt
    if (doc.readFailure) void documents.loadExplanation(taskId)
  }, [documents, taskId, readAttempt, doc.loading, doc.readFailure])

  const generate = useCallback(() => {
    agents.prompt(explainSession(taskId), {
      id: 'explain',
      lock: 'explain',
      kind: 'explain',
      context: contextRef.current,
      input: {},
      commit: (body) => documents.saveExplanation(taskId, body),
    })
  }, [agents, documents, taskId])

  const stop = useCallback(() => agents.cancel(explainSession(taskId)), [agents, taskId])

  const deleteExplanation = useCallback(async () => {
    // A failed run's message gives way to whatever the deletion reports.
    agents.cancel(explainSession(taskId))
    return documents.deleteExplanation(taskId)
  }, [agents, documents, taskId])

  const reload = useCallback(() => documents.loadExplanation(taskId), [documents, taskId])
  const retrySave = useCallback(() => documents.retrySaveExplanation(taskId), [documents, taskId])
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

  const generating = !!turn && !turn.error
  return {
    loading: !generating && (readyFor !== taskId || doc.loading),
    explanation: doc.explanation,
    generating,
    draft: turn?.draft ?? null,
    steps: turn?.steps ?? NO_STEPS,
    error: turn ? turn.error : doc.error,
    readFailure,
    saveError: doc.saveError,
    saving: doc.saving,
    unsaved: doc.saving || doc.saveError !== null,
    generate,
    stop,
    retrySave,
    deleteExplanation,
    reload,
  }
}
