import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../services/api/client'
import type { AgentTurn } from '../../services/agentTurns'
import type { ChatSourceScope } from '../../services/api'
import {
  appendTurn,
  createSession,
  deleteSession as deleteStoredSession,
  PartialSessionCreateError,
  startSessionTurn,
  type SessionTurnRequest,
  getSession,
  getSessionsForNote,
  importLegacySessions,
  renameSession as renameStoredSession,
  setSessionExtras,
  setSessionModel,
} from '../../services/chatHistoryService'
import { captureError } from '../../lib/errors'
import { randomUuid } from '../../lib/uuid'
import { explainFailure } from '../../lib/providerErrors'
import { useTrashUndo } from '../../hooks/useTrashUndo'
import { chatSlot, moveDetachedDraft, readLastContentSlot, slotHasContent } from './chatDraft'
import type { ChatMessage, ChatSessionSummary } from '../../types'

/** The model, source and thinking effort a conversation was saved with. */
export interface RestoredModelSelection {
  model: string
  provider: string
  thinking: string
}

/** Persisted conversation settings restored when a conversation is opened or a draft starts. */
export interface SessionExtras {
  resourceScope: ChatSourceScope | null
  customInstruction: string | null
}

/** Settings changed on a draft before its first turn has a conversation id. */
export interface DraftSessionExtras {
  resourceScope?: ChatSourceScope | null
  customInstruction?: string | null
}

/** The conversation the reader is in. `id` stays null until its first turn is accepted. */
export interface ActiveChat {
  id: string | null
  draftExtras?: DraftSessionExtras
  draftMoveFailed?: boolean
  remainingMessages?: ReadonlyArray<ChatMessage>
}

export interface Submission {
  conversationId: string
  request: SessionTurnRequest
  seed: ChatMessage[]
  noteId: string | null
  extras: SessionExtras
  title: string
}

function remapRequest(request: SessionTurnRequest, ids: Map<string, string>): SessionTurnRequest {
  if (request.userMessage) {
    const { parentId } = request.userMessage
    return {
      ...request,
      userMessage: { ...request.userMessage, parentId: parentId ? (ids.get(parentId) ?? null) : null },
    }
  }
  return {
    ...request,
    parentId: ids.get(request.parentId) ?? request.parentId,
    replaceFrom: request.replaceFrom && ids.get(request.replaceFrom),
  }
}

interface UseChatSessionsOptions {
  noteId?: string | null
  /** The page does not know its document yet. */
  opening?: boolean
  /**
   * A conversation a global search asked to open, keyed by a nonce that changes per request;
   * the panel selects it whatever note it belongs to, and with or without a note on screen.
   */
  openSession?: { sessionId: string; nonce: number } | null
  /** Shows a conversation (or the empty greeting when `messages` is empty) and scrolls to its newest message. */
  showConversation: (messages: ChatMessage[], activeParentId?: string | null) => void
  detach: () => void
  follow?: (turn: AgentTurn) => void
  onRemap?: (ids: ReadonlyMap<string, string>) => void
  /** The saved conversation selection, or null to use the user's default Chat selection. */
  onRestoreModel: (selection: RestoredModelSelection | null) => void
  /** The source selection and custom instruction of the opened conversation, or nulls for a draft. */
  onRestoreSessionExtras?: (extras: SessionExtras) => void
}

/** Loads the current conversation and binds a draft when the server accepts its first question. */
export function useChatSessions({
  noteId,
  opening,
  openSession,
  showConversation,
  detach,
  follow,
  onRemap,
  onRestoreModel,
  onRestoreSessionExtras,
}: UseChatSessionsOptions) {
  const { t } = useTranslation()
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [loading, setLoading] = useState<'note' | 'session' | null>(noteId || openSession ? 'note' : null)
  const [notice, setNotice] = useState<string | null>(null)
  const [importNotice, setImportNotice] = useState<string | null>(null)
  // True while the conversation on screen belongs to no note: the open note's context stays out.
  const [detached, setDetached] = useState(false)
  const activeChatRef = useRef<ActiveChat>({ id: null })
  const noteIdRef = useRef(noteId)
  const noteVisitRef = useRef(0)
  // Every switch of note or conversation takes a new number; a load that finds a newer number is stale.
  const loadSequenceRef = useRef(0)
  const openingIdRef = useRef<string | null>(null)
  // A deep link may select a detail before the note's import refreshes the list.
  const listSequenceRef = useRef(0)
  const newestListRef = useRef<{ noteId: string; request: number; list: Promise<ChatSessionSummary[]> } | null>(null)
  // The load sequence of a pending load that opens the latest conversation by itself.
  const latestLoadRef = useRef<number | null>(null)
  // Source and instruction edits can finish in a different order from the reader's changes.
  const extrasQueue = useRef(Promise.resolve())
  const callbacksRef = useRef({ showConversation, onRestoreModel, onRestoreSessionExtras, follow, onRemap })

  useLayoutEffect(() => {
    noteIdRef.current = noteId
    callbacksRef.current = { showConversation, onRestoreModel, onRestoreSessionExtras, follow, onRemap }
  })

  /**
   * Lists the conversations of the note on screen. Only the newest request writes state, while a superseded one
   * still hands its caller a list of that note: its own, or the newer request's when its own fails.
   */
  const refreshSessions = useCallback((): Promise<ChatSessionSummary[]> => {
    const current = noteIdRef.current
    if (!current) return Promise.resolve([])
    const request = ++listSequenceRef.current
    const list: Promise<ChatSessionSummary[]> = getSessionsForNote(current).then(
      (fetched) => {
        if (noteIdRef.current !== current) return []
        if (request === listSequenceRef.current) {
          const selectedId = activeChatRef.current.id
          setSessions((previous) => {
            const selected = previous.find((entry) => entry.id === selectedId)
            return selected && selected.noteId !== current && !fetched.some((entry) => entry.id === selected.id)
              ? [selected, ...fetched]
              : fetched
          })
        }
        return fetched
      },
      (error) => {
        if (noteIdRef.current !== current) return []
        const newest = newestListRef.current
        if (newest && newest.noteId === current && newest.request > request) return newest.list
        throw error
      },
    )
    newestListRef.current = { noteId: current, request, list }
    return list
  }, [])

  const startDraft = useCallback((model: 'keep' | 'default') => {
    openingIdRef.current = null
    setDetached(false)
    activeChatRef.current = { id: null }
    setActiveSessionId(null)
    callbacksRef.current.showConversation([])
    if (model === 'default') callbacksRef.current.onRestoreModel(null)
    callbacksRef.current.onRestoreSessionExtras?.({ resourceScope: null, customInstruction: null })
  }, [])

  const notifyMovedToTrash = useTrashUndo()

  /** Loads a conversation and shows it, unless the reader moved on while it was loading. */
  const showSession = useCallback(
    async (sessionId: string, sequence: number, selection: 'automatic' | 'explicit') => {
      const session = await getSession(sessionId)
      if (sequence !== loadSequenceRef.current) return
      if (!session) {
        setNotice(t('This conversation is no longer available.'))
        await refreshSessions()
        return
      }
      // The detail may have become detached since the list loaded. Only an explicit
      // selection can open it, with the document's draft, citations and writeback disabled.
      const ownsSession = !!session.noteId && session.noteId === noteIdRef.current
      if (!ownsSession && selection === 'automatic') {
        setSessions((current) => current.filter((entry) => entry.id !== sessionId))
        startDraft('keep')
        return
      }
      activeChatRef.current = { id: session.id }
      setActiveSessionId(session.id)
      setDetached(!ownsSession)
      // A searched conversation may sit outside the open note's list; keep its summary so the
      // header shows its real title instead of "New Chat".
      setSessions((current) =>
        current.some((entry) => entry.id === session.id)
          ? current
          : [
              {
                id: session.id,
                noteId: session.noteId,
                title: session.title,
                model: session.model,
                provider: session.provider ?? null,
                thinking: session.thinking ?? null,
                messageCount: session.messages.length,
                createdAt: session.createdAt,
                updatedAt: session.updatedAt,
                ...(session.resourceScope ? { resourceScope: session.resourceScope } : {}),
                ...(session.customInstruction ? { customInstruction: session.customInstruction } : {}),
              },
              ...current,
            ],
      )
      if (session.activeTurn) {
        callbacksRef.current.showConversation([...session.messages], session.activeTurn.parentId)
        callbacksRef.current.follow?.(session.activeTurn)
      } else {
        callbacksRef.current.showConversation([...session.messages])
      }
      callbacksRef.current.onRestoreModel(
        session.model
          ? { model: session.model, provider: session.provider ?? '', thinking: session.thinking ?? '' }
          : null,
      )
      callbacksRef.current.onRestoreSessionExtras?.({
        resourceScope: session.resourceScope ?? null,
        customInstruction: session.customInstruction ?? null,
      })
    },
    [refreshSessions, startDraft, t],
  )

  // Import belongs to the note. Only the automatic detail selection is superseded
  // when a user or a URL chooses a particular session during that import.
  useLayoutEffect(() => {
    detach()
    const visit = ++noteVisitRef.current
    const sequence = ++loadSequenceRef.current
    const preferredSlot = readLastContentSlot(noteId)
    setNotice(null)
    setImportNotice(null)
    setSessions([])
    startDraft('keep')
    if (!noteId) {
      setLoading(null)
      return () => {
        loadSequenceRef.current++
      }
    }
    setLoading('note')
    latestLoadRef.current = sequence
    void (async () => {
      try {
        try {
          const skipped = await importLegacySessions()
          if (visit === noteVisitRef.current && skipped > 0) {
            setImportNotice(
              t('{{count}} earlier conversations could not be moved to your account.', { count: skipped }),
            )
          }
        } catch {
          if (visit === noteVisitRef.current) {
            setImportNotice(t('Earlier conversations are still in this browser. Reload to retry the import.'))
          }
        }
        if (visit !== noteVisitRef.current) return
        const list = await refreshSessions()
        if (sequence !== loadSequenceRef.current || list.length === 0) return
        if (preferredSlot && slotHasContent(preferredSlot)) {
          if (preferredSlot.startsWith('conversation/')) {
            const preferredId = preferredSlot.slice('conversation/'.length)
            if (list.some((entry) => entry.id === preferredId)) {
              await showSession(preferredId, sequence, 'automatic')
              return
            }
          } else if (preferredSlot === chatSlot(null, noteId)) {
            return
          }
        }
        await showSession(list[0].id, sequence, 'automatic')
      } catch (error) {
        if (sequence !== loadSequenceRef.current) return
        captureError(error, 'chat-history-load')
        setNotice(explainFailure('Could not load chat history.', error, t))
      } finally {
        if (sequence === loadSequenceRef.current) {
          latestLoadRef.current = null
          setLoading(null)
        }
      }
    })()
    return () => {
      noteVisitRef.current += 1
      loadSequenceRef.current += 1
      listSequenceRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId])

  // Every detail transition owns its loading state, including the replacement
  // chosen after a deletion. A later selection alone can take over that state.
  const openDetail = useCallback(
    async (id: string | null, refreshList: boolean) => {
      detach()
      const sequence = ++loadSequenceRef.current
      openingIdRef.current = id
      if (!id) latestLoadRef.current = sequence
      setNotice(null)
      setLoading('session')
      try {
        const list = refreshList
          ? await refreshSessions().catch((error) => {
              captureError(error, 'chat-history-load')
              if (sequence === loadSequenceRef.current) {
                setNotice(explainFailure('Could not load chat history.', error, t))
              }
              return []
            })
          : []
        if (sequence !== loadSequenceRef.current) return
        const target = id ?? list[0]?.id
        if (target) {
          openingIdRef.current = target
          await showSession(target, sequence, id ? 'explicit' : 'automatic')
        }
      } catch (error) {
        if (sequence !== loadSequenceRef.current) return
        captureError(error, 'chat-history-load')
        setNotice(explainFailure('Could not load this conversation.', error, t))
      } finally {
        if (sequence === loadSequenceRef.current) {
          openingIdRef.current = null
          latestLoadRef.current = null
          setLoading(null)
        }
      }
    },
    [detach, refreshSessions, showSession, t],
  )

  const selectSession = useCallback((sessionId: string) => openDetail(sessionId, false), [openDetail])

  useLayoutEffect(() => {
    if (openSession?.sessionId) void openDetail(openSession.sessionId, true)
    // A nonce represents one explicit navigation, even when callbacks change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSession?.nonce])

  const newChat = useCallback(() => {
    detach()
    loadSequenceRef.current += 1
    setLoading(null)
    setNotice(null)
    startDraft('default')
  }, [detach, startDraft])

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      const note = noteIdRef.current
      const sequence = loadSequenceRef.current
      try {
        await renameStoredSession(sessionId, title)
      } catch (error) {
        captureError(error, 'chat-history-rename')
        if (sequence === loadSequenceRef.current) {
          setNotice(explainFailure('Could not rename this conversation.', error, t))
        }
        return
      }
      // The note on screen decides, so a return to the note receives the result too.
      if (note !== noteIdRef.current) return
      await refreshSessions().catch((error) => captureError(error, 'chat-history-load'))
    },
    [refreshSessions, t],
  )

  const deleteSession = useCallback(
    async (sessionId: string) => {
      const note = noteIdRef.current
      const sequence = loadSequenceRef.current
      const title = sessions.find((session) => session.id === sessionId)?.title ?? t('Chat conversation')
      try {
        await deleteStoredSession(sessionId)
      } catch (error) {
        captureError(error, 'chat-history-delete')
        if (sequence === loadSequenceRef.current) {
          setNotice(explainFailure('Could not delete this conversation.', error, t))
        }
        return
      }
      notifyMovedToTrash('conversation', sessionId, title, async () => {
        if (note === noteIdRef.current) await refreshSessions()
      })
      if (note !== noteIdRef.current) return
      setSessions((current) => current.filter((entry) => entry.id !== sessionId))
      // A pending load of the latest conversation may hold a list or detail read before the delete.
      const choosingLatest = latestLoadRef.current === loadSequenceRef.current
      if (activeChatRef.current.id === sessionId) {
        const requested = openingIdRef.current
        startDraft('default')
        await openDetail(requested !== sessionId ? requested : null, true)
        return
      }
      if (choosingLatest) {
        await openDetail(null, true)
        return
      }
      if (openingIdRef.current === sessionId) {
        loadSequenceRef.current += 1
        openingIdRef.current = null
        setLoading(null)
      }
      // Supersedes a list read before the delete, which would bring the conversation back.
      await refreshSessions().catch((error) => {
        captureError(error, 'chat-history-load')
        if (sequence === loadSequenceRef.current) {
          setNotice(explainFailure('Could not load chat history.', error, t))
        }
      })
    },
    [notifyMovedToTrash, openDetail, refreshSessions, sessions, startDraft, t],
  )

  const submit = useCallback(
    async (submission: Submission, signal?: AbortSignal) => {
      const chat = activeChatRef.current
      const { noteId, seed, title, extras } = submission
      const aborted = () => {
        if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
      }
      const send = () =>
        signal
          ? startSessionTurn(submission.conversationId, submission.request, signal)
          : startSessionTurn(submission.conversationId, submission.request)

      async function rebuild() {
        // A restored original can coexist with the replacement, so every stored id changes together.
        const ids = new Map(seed.map(({ id }) => [id, randomUuid()]))
        const messages = seed.map((message) => ({
          ...message,
          id: ids.get(message.id) ?? message.id,
          parentId: message.parentId ? (ids.get(message.parentId) ?? null) : null,
        }))
        const bind = (id: string) => {
          const oldId = submission.conversationId
          submission.conversationId = id
          submission.request = remapRequest(submission.request, ids)
          submission.seed = messages
          chat.id = id
          chat.draftMoveFailed = !moveDetachedDraft(chatSlot(oldId, noteId), chatSlot(id, noteId), oldId, id, ids)
          if (activeChatRef.current !== chat) return
          setActiveSessionId(id)
          setSessions((entries) => entries.map((entry) => (entry.id === oldId ? { ...entry, id } : entry)))
          callbacksRef.current.onRemap?.(ids)
        }
        try {
          const created = await createSession(noteId, {
            title,
            model: submission.request.model,
            provider: submission.request.provider ?? '',
            thinking: submission.request.thinking ?? '',
            messages,
            rebuild: true,
            ...extras,
          })
          bind(created.id)
        } catch (error) {
          if (error instanceof PartialSessionCreateError) {
            bind(error.session.id)
            chat.remainingMessages = error.remainingMessages
            throw error.cause
          }
          throw error
        }
      }

      let result
      try {
        aborted()
        if (chat.remainingMessages) {
          await appendTurn(submission.conversationId, chat.remainingMessages)
          delete chat.remainingMessages
        }
        aborted()
        result = await send()
      } catch (error) {
        if (!(error instanceof ApiError && error.statusCode === 404) || submission.request.create) throw error
        aborted()
        delete chat.remainingMessages
        await rebuild()
        aborted()
        result = await send()
      }

      chat.id = result.conversation.id
      if (activeChatRef.current === chat) {
        setActiveSessionId(chat.id)
        setSessions((entries) => [result.conversation, ...entries.filter((entry) => entry.id !== chat.id)])
      } else if (noteId && noteId === noteIdRef.current) {
        void refreshSessions().catch((error) => captureError(error, 'chat-history-load'))
      }
      // An instruction can change while the initial POST is awaiting acknowledgement.
      const pending = chat.draftExtras
      if (pending) {
        delete chat.draftExtras
        const changes: DraftSessionExtras = {}
        if (pending.customInstruction !== undefined && pending.customInstruction !== extras.customInstruction)
          changes.customInstruction = pending.customInstruction
        if (
          pending.resourceScope !== undefined &&
          JSON.stringify(pending.resourceScope) !== JSON.stringify(extras.resourceScope)
        )
          changes.resourceScope = pending.resourceScope
        if (Object.keys(changes).length) {
          void setSessionExtras(chat.id, changes).catch((error) => captureError(error, 'chat-history-extras'))
        }
      }
      return result.turn
    },
    [refreshSessions],
  )

  function finishTurn(title: unknown) {
    const id = activeChatRef.current.id
    if (id && typeof title === 'string' && title) {
      setSessions((entries) => entries.map((entry) => (entry.id === id ? { ...entry, title } : entry)))
    }
    void refreshSessions().catch((error) => captureError(error, 'chat-history-load'))
  }

  /** Remembers the model, source and thinking effort chosen in the conversation on screen. */
  const saveModel = useCallback((modelId: string, provider: string, thinking: string) => {
    const id = activeChatRef.current.id
    if (!id) return
    setSessionModel(id, modelId, provider, thinking).catch((error) => captureError(error, 'chat-history-model'))
  }, [])

  /** Remembers the source selection and custom instruction of the conversation on screen. */
  const saveExtras = useCallback(
    (extras: { resourceScope?: ChatSourceScope | null; customInstruction?: string | null }): Promise<void> => {
      const chat = activeChatRef.current
      if (!chat.id) {
        chat.draftExtras = { ...chat.draftExtras, ...extras }
        return Promise.resolve()
      }
      const run = async () => {
        const id = chat.id
        if (!id) return
        await setSessionExtras(id, extras)
      }
      const queued = extrasQueue.current.then(run)
      extrasQueue.current = queued.catch(() => undefined)
      return queued
    },
    [],
  )

  return {
    sessions,
    activeSessionId,
    activeChatRef,
    loading: loading !== null || (Boolean(opening) && activeSessionId === null),
    openingSession: loading === 'session',
    notice: notice ?? importNotice,
    setNotice,
    detached,
    selectSession,
    newChat,
    renameSession,
    deleteSession,
    submit,
    finishTurn,
    saveModel,
    saveExtras,
  }
}
