import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { apiService, type ChatAttachment } from '../../services/api'
import { getSession } from '../../services/chatHistoryService'
import type { ChatMessage } from '../../types'
import { captureError } from '../../lib/errors'
import { removeUnsent, useUnsentQuestions, type UnsentQuestion } from './chatDraft'
import type { ChatComposer } from './useChatComposer'
import type { UnsentQuestionItem } from './UnsentQuestionList'

let submittingSnapshot: ReadonlySet<string> = new Set()
const submittingListeners = new Set<() => void>()

function notifySubmitting(): void {
  for (const listener of [...submittingListeners]) listener()
}

/** Marks a turn whose request is still on its way to the server. */
export function markTurnSubmitting(turnId: string): void {
  if (submittingSnapshot.has(turnId)) return
  submittingSnapshot = new Set(submittingSnapshot).add(turnId)
  notifySubmitting()
}

export function unmarkTurnSubmitting(turnId: string): void {
  if (!submittingSnapshot.has(turnId)) return
  const next = new Set(submittingSnapshot)
  next.delete(turnId)
  submittingSnapshot = next
  notifySubmitting()
}

function subscribeSubmitting(listener: () => void): () => void {
  submittingListeners.add(listener)
  return () => {
    submittingListeners.delete(listener)
  }
}

function useSubmittingTurns(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeSubmitting,
    () => submittingSnapshot,
    () => submittingSnapshot,
  )
}

/** Drops attachments the server no longer has; a failed check keeps the file. */
export async function filterExistingAttachments(attachments: ChatAttachment[]): Promise<ChatAttachment[]> {
  const checked = await Promise.all(
    attachments.map(async (attachment) => {
      try {
        return (await apiService.chatAttachmentExists(attachment.id)) ? attachment : null
      } catch (error) {
        captureError(error, 'chat-attachment-check')
        return attachment
      }
    }),
  )
  return checked.filter((attachment): attachment is ChatAttachment => attachment !== null)
}

type CheckResult = 'delivered' | 'keep'

interface UseUnsentInboxOptions {
  slot: string
  /** Current conversation messages, used to decide whether an edit target exists here. */
  messages: ReadonlyArray<ChatMessage>
  sessionLoaded: boolean
  liveTurnId: string | null
  activeUnsentTurnId: string | null
  composer: ChatComposer
  refreshSession: (conversationId: string) => void
  /** Opens the delivered question's conversation when its new-chat slot is otherwise still empty. */
  openDeliveredNewChat?: (conversationId: string, newSlot: string) => void
}

/**
 * Unsent questions of the current draft: removes entries the server already stored,
 * puts one back into the composer, and discards one with its unreferenced attachments.
 */
export function useUnsentInbox(options: UseUnsentInboxOptions) {
  const { slot, messages, sessionLoaded, liveTurnId, activeUnsentTurnId, composer, refreshSession } = options
  const questions = useUnsentQuestions(slot)
  const submitting = useSubmittingTurns()

  const slotRef = useRef(slot)
  slotRef.current = slot
  const questionsRef = useRef(questions)
  questionsRef.current = questions
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const composerRef = useRef(composer)
  composerRef.current = composer
  const refreshSessionRef = useRef(refreshSession)
  refreshSessionRef.current = refreshSession
  const openDeliveredRef = useRef(options.openDeliveredNewChat)
  openDeliveredRef.current = options.openDeliveredNewChat
  const checksRef = useRef(new Map<string, Promise<CheckResult>>())

  const checkStored = useCallback((id: string | null | undefined, entry: UnsentQuestion): Promise<CheckResult> => {
    if (!entry.conversationId) return Promise.resolve('keep')
    const key = `${id ?? ''}\u0000${entry.turnId}\u0000${entry.conversationId}`
    const running = checksRef.current.get(key)
    if (running) return running
    const promise = getSession(entry.conversationId)
      .then((session): CheckResult => {
        if (!session) return 'keep'
        const delivered =
          session.messages.some((message) => message.id === entry.questionId) ||
          session.activeTurn?.id === entry.turnId
        return delivered ? 'delivered' : 'keep'
      })
      .catch((error) => {
        captureError(error, 'chat-unsent-check')
        return 'keep' as const
      })
      .finally(() => {
        checksRef.current.delete(key)
      })
    checksRef.current.set(key, promise)
    return promise
  }, [])

  useEffect(() => {
    if (!sessionLoaded) return
    const id = slot
    for (const entry of questions) {
      if (submitting.has(entry.turnId)) continue
      void checkStored(id, entry).then((result) => {
        if (result !== 'delivered') return
        openDeliveredRef.current?.(entry.conversationId, id)
        removeUnsent(id, entry.turnId)
      })
    }
  }, [sessionLoaded, questions, submitting, slot, checkStored])

  const restore = useCallback(
    async (turnId: string) => {
      const id = slotRef.current
      const entry = questionsRef.current.find((candidate) => candidate.turnId === turnId)
      if (!entry) return
      if ((await checkStored(id, entry)) === 'delivered') {
        if (slotRef.current !== id) return
        removeUnsent(id, turnId)
        refreshSessionRef.current(entry.conversationId)
        return
      }
      if (slotRef.current !== id) return
      const attachments = await filterExistingAttachments(entry.attachments)
      if (slotRef.current !== id) return
      const dropped = attachments.length !== entry.attachments.length
      const editing = Boolean(entry.editOf && messagesRef.current.some((message) => message.id === entry.editOf))
      if (!composerRef.current.load({ ...entry, attachments }, { edit: editing })) return
      if (dropped) composerRef.current.setAttachmentError('missing')
      removeUnsent(id, turnId)
    },
    [checkStored],
  )

  const discard = useCallback(async (turnId: string) => {
    const id = slotRef.current
    const entry = questionsRef.current.find((candidate) => candidate.turnId === turnId)
    if (!entry) return
    removeUnsent(id, turnId)
    if (!entry.attachments.length) return
    let stored: ReadonlyArray<ChatMessage> = []
    if (entry.conversationId) {
      try {
        stored = (await getSession(entry.conversationId))?.messages ?? []
      } catch (error) {
        captureError(error, 'chat-unsent-check')
        return
      }
    }
    const referenced = new Set<string>()
    for (const message of [...stored, ...messagesRef.current]) {
      for (const attachment of message.attachments ?? []) referenced.add(attachment.id)
    }
    for (const attachment of entry.attachments) {
      if (referenced.has(attachment.id)) continue
      try {
        await apiService.deleteChatAttachment(attachment.id)
      } catch (error) {
        captureError(error, 'chat-attachment-delete')
      }
    }
  }, [])

  const items: UnsentQuestionItem[] = questions
    .filter((entry) => entry.turnId !== liveTurnId && entry.turnId !== activeUnsentTurnId)
    .map((entry) => ({
      turnId: entry.turnId,
      text: entry.text,
      quote: entry.quote,
      attachments: entry.attachments.map(({ id, name }) => ({ id, name })),
      sending: submitting.has(entry.turnId),
    }))

  return { items, entries: questions, restore, discard }
}
