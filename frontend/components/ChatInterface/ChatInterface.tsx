import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { ArrowDown, ArrowUp, Loader2, Paperclip, RotateCcw, Square, X } from 'lucide-react'
import {
  controlBandButton,
  controlChip,
  controlFieldInner,
  controlIconButton,
  controlPrimaryButton,
  focusRing,
} from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { randomUuid } from '@/lib/uuid'
import type { ChatAttachment, ChatResourceScope, ChatSourceScope } from '../../services/api'
import { normalizeSourceScope } from '../../services/api/chatScope'
import { MAX_CHAT_ATTACHMENTS, MAX_TOTAL_IMAGE_BYTES } from '../../services/api/chatLimits'
import { explainError, explainFailure } from '../../lib/providerErrors'
import { ChatFeedbackRating, ChatMessage } from '../../types'
import type { NoteWriteback } from '../../types/noteWriteback'
import { QuotedContextPopup, type QuotedContext } from '../QuotedContextPopup'
import { useToken } from '../../contexts/TokenContext'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { useMissingDefaults, type PurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { blockNotice, findModel, modelBlock } from '../../lib/modelCatalog'
import { DefaultModelNotice } from '../DefaultModelNotice'
import {
  generateTitle,
  type SessionTurnRequest,
  clearMessageFeedback,
  exportConversation as fetchConversationExport,
  saveConversationAsNote,
  setMessageFeedback,
} from '../../services/chatHistoryService'
import { ChatHeader } from './ChatHeader'
import { SuggestedQuestions } from './SuggestedQuestions'
import { settingsSectionUrl } from '@/pages/Settings/settingsRouting'
import { UserModelSelector } from '../UserModelSelector'
import { ComposerShell } from '../Composer/ComposerShell'
import { ThinkingSelector } from '../ThinkingSelector'
import { AgentStepTrail } from './AgentStepTrail'
import { MessageBubble } from './MessageBubble'
import { BranchNavigator, type BranchNavigation } from './BranchNavigator'
import { TypingIndicator } from './TypingIndicator'
import { QuotedContextBadge } from './QuotedContextBadge'
import { QuestionTickRail } from '../QuestionTickRail'
import { NoteEditDiffDialog } from './NoteEditDiffDialog'
import { ChatScopeSelector } from './ChatScopeSelector'
import { ChatInstructionsDialog } from './ChatInstructionsDialog'
import { buildChatRequestRouting } from './chatRequestRouting'
import { buildRewritePrompt, noteMarkdownToChatMarkers } from './noteWriteback'
import { useChatWriteback } from './useChatWriteback'
import {
  chatSlot,
  openingSlot,
  readEditDraft,
  readUnsent,
  rememberContentSlot,
  removeUnsent,
  saveUnsent,
  unsentSlotFor,
  writeEditDraft,
  type ChatSurface,
  type UnsentQuestion,
  type UnsentSource,
} from './chatDraft'
import { downloadMarkdownFile } from './downloadMarkdown'
import { warmAgent } from '../../services/agentTurns'
import { useChatTurn } from './useChatTurn'
import {
  useChatSessions,
  type RestoredModelSelection,
  type SessionExtras,
  type Submission,
} from './useChatSessions'
import {
  buildChatTree,
  normalizeChatTree,
  removeSubtree,
  resolveChatPath,
  ROOT_PARENT,
  selectBranch,
  selectBranchPath,
  type BranchSelections,
} from './chatTree'
import { captureError } from '../../lib/errors'
import { contentLabel } from '@/lib/contentLabel'
import { UnsentQuestionList } from './UnsentQuestionList'
import { textToHtml, useChatComposer, type ChatComposer } from './useChatComposer'
import {
  filterExistingAttachments,
  markTurnSubmitting,
  unmarkTurnSubmitting,
  useUnsentInbox,
} from './useUnsentInbox'

export interface SavedChatNote {
  taskId: string
  fileName: string
  title: string
}

export interface ChatOpening {
  /** The list that names the document could not be read. */
  failed: boolean
  retry: () => void
}

export interface ChatInterfaceProps {
  /**
   * @deprecated Use quotedContext instead for richer context support
   */
  quotedText?: string
  /**
   * @deprecated Use onClearQuotedContext instead
   */
  onClearQuote?: () => void
  /** Selected context from note with both HTML (for display) and plain text (for LLM) */
  quotedContext?: QuotedContext | null
  /** Monotonic id for each user selection, including repeated same-text selections */
  quotedContextVersion?: number
  /** Called when user edits the selected context before confirming */
  onUpdateQuotedContext?: (context: QuotedContext) => void
  /** Called when quoted context is cleared/dismissed */
  onClearQuotedContext?: () => void
  /** Called when user confirms the quoted context to add it to the message */
  onConfirmQuotedContext?: () => void
  /** Immediately attach the selected context, bypassing the legacy confirmation popup */
  autoConfirmQuotedContext?: boolean
  /** The Chat model, source and thinking effort; `select('', '')` returns to the purpose default. */
  selection: PurposeModelSelection
  /** Note ID to associate chat sessions with */
  noteId?: string | null
  /** The page this panel belongs to; it keys what the reader types before a document is open. */
  surface?: ChatSurface
  /** Set while the page does not know yet which document it opens. Typing is kept; sending waits. */
  opening?: ChatOpening | null
  documentMarkdown?: string
  /** A conversation a global search asked to open; a new nonce selects it again. */
  openSession?: { sessionId: string; nonce: number } | null
  /** Server-validated resource boundary available to the current-document Agent tool */
  resourceScope?: ChatResourceScope
  /** Present while an editable note is open: lets answers be inserted into it and rewrites be applied as edits */
  noteWriteback?: NoteWriteback
  /** Called after Save as note succeeds so the page can refresh its note list. */
  onNoteSaved?: (note: SavedChatNote) => void
  /** Opens the note created from the chat branch. */
  onOpenNote?: (note: SavedChatNote) => void
}

const ATTACHMENT_ACCEPT = '.png,.jpg,.jpeg,.webp,.txt,.md,.csv,.json,.pdf'

/** Distance from the bottom (px) within which the message list keeps following new content. */
const FOLLOW_THRESHOLD_PX = 48

function quoteSignatureOf(context: QuotedContext, version: number | undefined): string {
  return `${version ?? 'unversioned'}\u0000${context.html}\u0000${context.text}`
}

interface ChatErrorBubbleProps {
  type: 'insufficient_tokens' | 'generic'
  message?: string
  onGetTokens?: () => void
  onRetry?: () => void
  onSendWithoutImages?: () => void
  branch?: BranchNavigation
  t: (key: string) => string
}

function ChatErrorBubble({ type, message, onGetTokens, onRetry, onSendWithoutImages, branch, t }: ChatErrorBubbleProps) {
  return (
    <div className="flex flex-col gap-2">
      <div className="max-w-[85%] rounded-2xl rounded-tl-sm bg-destructive/10 px-4 py-3 ring-1 ring-destructive/20">
        {type === 'insufficient_tokens' ? (
          <div className="space-y-2">
            <p className="text-sm text-destructive">{t('Insufficient tokens to send a message.')}</p>
            <button onClick={onGetTokens} className={controlPrimaryButton}>
              {t('insufficient_balance_get_tokens')}
            </button>
          </div>
        ) : (
          <p className="text-sm text-destructive">{explainError(message ?? '', t)}</p>
        )}
        {(onRetry || onSendWithoutImages) && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {onRetry && (
              <button type="button" onClick={onRetry} className={controlChip}>
                <RotateCcw className="size-3" aria-hidden="true" />
                {t('Retry')}
              </button>
            )}
            {onSendWithoutImages && (
              <button type="button" onClick={onSendWithoutImages} className={controlChip}>
                {t('Send without images')}
              </button>
            )}
          </div>
        )}
      </div>
      {branch && branch.count > 1 && <BranchNavigator {...branch} />}
    </div>
  )
}

export function ChatInterface({
  quotedText,
  onClearQuote,
  quotedContext,
  quotedContextVersion,
  onUpdateQuotedContext,
  onClearQuotedContext,
  onConfirmQuotedContext,
  autoConfirmQuotedContext = false,
  selection,
  noteId,
  surface = 'note',
  opening = null,
  documentMarkdown,
  openSession,
  resourceScope,
  noteWriteback,
  onNoteSaved,
  onOpenNote,
}: ChatInterfaceProps): JSX.Element {
  const { t } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  const { refreshBalance } = useToken()
  const catalog = useModelCatalog()
  const { model: selectedModelId, provider, thinking: selectedThinking, select: selectModel } = selection
  const defaultModelLoading = useMissingDefaults() === 'loading' && !selectedModelId
  const currentSource = selectedModelId
    ? { model: selectedModelId, provider: provider || '', thinking: selectedThinking }
    : undefined
  const currentSourceRef = useRef<UnsentSource | undefined>(undefined)
  currentSourceRef.current = currentSource
  const restoreUnsentSource = useCallback(
    (source: UnsentSource) => {
      selectModel(source.model, source.provider, source.thinking)
    },
    [selectModel],
  )

  const [loadingBlockedSend, setLoadingBlockedSend] = useState(false)
  const [sourceScope, setSourceScope] = useState<ChatSourceScope>({ note_ids: [], course_ids: [] })
  const [conversationInstruction, setConversationInstruction] = useState<string | null>(null)
  const [instructionsOpen, setInstructionsOpen] = useState(false)
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const [staleRetry, setStaleRetry] = useState<{ replyId: string | null } | null>(null)
  const [exportNotice, setExportNotice] = useState<
    { kind: 'status'; note: SavedChatNote } | { kind: 'error'; action: string; cause: unknown } | null
  >(null)
  const savingNoteRef = useRef(false)
  const [allMessages, setAllMessages] = useState<ChatMessage[]>([])
  const allMessagesRef = useRef(allMessages)
  allMessagesRef.current = allMessages
  const [branchSelections, setBranchSelections] = useState<BranchSelections>({})
  const chatTree = useMemo(() => buildChatTree(allMessages), [allMessages])
  const pathLevels = useMemo(() => resolveChatPath(chatTree, branchSelections), [chatTree, branchSelections])
  const messages = useMemo(() => pathLevels.map((level) => level.message), [pathLevels])

  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const followLatestRef = useRef(true)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const chatInputRef = useRef<HTMLTextAreaElement>(null)
  const focusedQuoteRef = useRef<string | null>(null)
  const selectionOriginRef = useRef<{ signature: string; noteId: string | null | undefined } | null>(null)
  const confirmedQuotedSignatureRef = useRef<string | null>(null)
  const rewriteTargetsRef = useRef<Map<string, string>>(new Map())
  const composerRef = useRef<ChatComposer | null>(null)
  const activeChatStateRef = useRef<{ id: string | null } | null>(null)
  const draftContextRef = useRef<{
    slot: string
    detached: boolean
    boundNoteId: string | null | undefined
  }>({ slot: '', detached: false, boundNoteId: null })
  const editResumeRef = useRef<string | null>(null)
  const editChatRef = useRef<object | null>(null)
  const openDeliveredRef = useRef<((conversationId: string, newSlot: string) => void) | null>(null)

  // Follow new messages and the streaming reply while the reader sits at the bottom;
  // once they scroll up to read, the position stays where they left it.
  const handleMessagesScroll = useCallback(() => {
    const area = scrollAreaRef.current
    if (!area) return
    const atBottom = area.scrollHeight - area.scrollTop - area.clientHeight <= FOLLOW_THRESHOLD_PX
    followLatestRef.current = atBottom
    setShowJumpToLatest(!atBottom)
  }, [])

  const jumpToLatest = useCallback(() => {
    const area = scrollAreaRef.current
    if (!area) return
    followLatestRef.current = true
    area.scrollTop = area.scrollHeight
    setShowJumpToLatest(false)
  }, [])

  // Opening a conversation starts at its newest message.
  const showConversation = useCallback((next: ChatMessage[], activeParentId?: string | null) => {
    followLatestRef.current = true
    setShowJumpToLatest(false)
    setExportNotice(null)
    const tree = normalizeChatTree(next)
    setAllMessages(tree)
    setBranchSelections(activeParentId ? selectBranchPath(tree, {}, activeParentId) : {})
  }, [])

  // A replaced conversation has fresh message ids; keep the open tree and branch choices pointing at them.
  const handleConversationReplaced = useCallback((idMap: ReadonlyMap<string, string>) => {
    setAllMessages((current) =>
      current.map((message) => {
        const nextId = idMap.get(message.id)
        const nextParentId = message.parentId ? (idMap.get(message.parentId) ?? message.parentId) : message.parentId
        if (!nextId && nextParentId === message.parentId) return message
        return {
          ...message,
          ...(nextId ? { id: nextId } : {}),
          ...(nextParentId !== message.parentId ? { parentId: nextParentId } : {}),
        }
      }),
    )
    setBranchSelections((prev) => {
      const next: Record<string, string> = {}
      for (const [parent, child] of Object.entries(prev)) {
        const mappedParent = parent === ROOT_PARENT ? ROOT_PARENT : (idMap.get(parent) ?? parent)
        next[mappedParent] = idMap.get(child) ?? child
      }
      return next
    })
    const targets = new Map<string, string>()
    for (const [id, target] of rewriteTargetsRef.current) targets.set(idMap.get(id) ?? id, target)
    rewriteTargetsRef.current = targets
    const conversationId = activeChatStateRef.current?.id ?? undefined
    const context = draftContextRef.current
    const nextSlot = conversationId ? chatSlot(conversationId, context.boundNoteId) : context.slot
    composerRef.current?.remap(idMap, conversationId, nextSlot)
  }, [])

  const restoreModel = useCallback(
    (restored: RestoredModelSelection | null) => {
      if (restored?.model) selectModel(restored.model, restored.provider, restored.thinking)
      else selectModel('', '')
    },
    [selectModel],
  )

  // Opening a conversation or starting a draft restores its source tags and instruction override.
  const restoreSessionExtras = useCallback(
    (extras: SessionExtras) => {
      setSourceScope(
        extras.resourceScope
          ? { note_ids: [...extras.resourceScope.note_ids], course_ids: [...extras.resourceScope.course_ids] }
          : { note_ids: [], course_ids: [] },
      )
      setConversationInstruction(extras.customInstruction)
      setInstructionsOpen(false)
    },
    [],
  )
  const { liveReply, start, stop, follow, detach, reload, unsent } = useChatTurn({
    sessionId: () => (history.loading ? null : history.activeChatRef.current.id),
    submit: (submission, signal) => history.submit(submission, signal),
    refresh: (messages, turn) => {
      const tree = normalizeChatTree(messages)
      setAllMessages(tree)
      // The panel moves to work started elsewhere; a reread of known messages keeps the reader's branch.
      if (turn) {
        setBranchSelections((choices) =>
          selectBranch(
            turn.parentId ? selectBranchPath(tree, choices, turn.parentId) : choices,
            turn.parentId,
            turn.id,
          ),
        )
        return
      }
      const known = new Set(allMessages.map(({ id }) => id))
      const added = tree.findLast(({ id }) => !known.has(id))
      if (added) setBranchSelections((choices) => selectBranchPath(tree, choices, added.id))
    },
    finish: (reply, result, submission) => {
      setAllMessages((current) => [...current.filter((message) => message.id !== reply.id), reply])
      if (submission && reply.parentId) {
        setBranchSelections((choices) => selectBranch(choices, reply.parentId, reply.id))
      }
      history.finishTurn(result.meta.title)
      refreshBalance()
    },
    conflict: (submission) => {
      setAllMessages(submission.seed)
      const { request } = submission
      const userMessage = request.userMessage
      const key = unsentSlotFor(submission)
      const requestSource: UnsentSource = {
        model: request.model,
        provider: request.provider ?? '',
        thinking: request.thinking ?? '',
      }
      const fallback: UnsentQuestion | null = userMessage
        ? {
            turnId: request.turnId,
            questionId: userMessage.id,
            conversationId: submission.conversationId,
            text: userMessage.content,
            quote: userMessage.quotedText
              ? { text: userMessage.quotedText, html: textToHtml(userMessage.quotedText) }
              : null,
            attachments: userMessage.attachments ?? [],
            source: requestSource,
            savedAt: Date.now(),
          }
        : null
      const restorable = readUnsent(key).find((candidate) => candidate.turnId === request.turnId) ?? fallback
      const editing = Boolean(
        restorable?.editOf && submission.seed.some((message) => message.id === restorable.editOf),
      )
      const composer = composerRef.current
      if (restorable && composer?.isEmpty()) {
        if (composer.load(restorable, { edit: editing })) removeUnsent(key, request.turnId)
      }
      history.setNotice(
        t(
          editing
            ? 'Another window started an answer in this conversation, so your question was not sent.'
            : 'Another window started an answer in this conversation, so your question was not sent. When that answer finishes, send it again; it will follow that answer.',
        ),
      )
    },
    delivery: (submission, delivered) => {
      const key = unsentSlotFor(submission)
      unmarkTurnSubmitting(submission.request.turnId)
      if (!delivered) return
      removeUnsent(key, submission.request.turnId)
      // An accepted first question moves its unsent entry from the new-chat slot into the conversation.
      const moved = chatSlot(submission.conversationId, submission.noteId)
      if (moved !== key) removeUnsent(moved, submission.request.turnId)
      openDeliveredRef.current?.(submission.conversationId, key)
    },
    staleRetry: (submission) => {
      setStaleRetry({ replyId: submission.request.replaceFrom ?? null })
    },
    report: (action, error) => {
      captureError(error, 'chat-turn')
      history.setNotice(explainFailure(action, error, t))
    },
  })
  const liveReplyRef = useRef(liveReply)
  liveReplyRef.current = liveReply
  const isSending = liveReply !== null
  const history: ReturnType<typeof useChatSessions> = useChatSessions({
    noteId,
    opening: opening !== null,
    openSession,
    showConversation,
    detach,
    follow,
    onRemap: handleConversationReplaced,
    onRestoreModel: restoreModel,
    onRestoreSessionExtras: restoreSessionExtras,
  })
  const loadingForSend = history.loading || defaultModelLoading || catalog.status === 'loading'
  useEffect(() => {
    if (!loadingForSend) setLoadingBlockedSend(false)
  }, [loadingForSend])
  const { activeChatRef, saveModel, saveExtras, setNotice, detached } = history
  // An accepted first question opens its conversation when the reader is still looking at an
  // otherwise empty new-chat slot; a question sent on screen already shows its own message.
  const openDeliveredConversation = useCallback(
    (conversationId: string, newSlot: string) => {
      if (detached) return
      if (!newSlot.startsWith('new/') || draftContextRef.current.slot !== newSlot) return
      if (activeChatRef.current.id !== null) return
      if (allMessagesRef.current.length > 0 || liveReplyRef.current !== null) return
      if (!composerRef.current?.isEmpty()) return
      history.selectSession(conversationId)
    },
    [activeChatRef, detached, history],
  )
  openDeliveredRef.current = openDeliveredConversation
  const warmed = useRef(false)
  useEffect(() => {
    if (history.loading || warmed.current) return
    warmed.current = true
    warmAgent()
  }, [history.loading])

  useEffect(() => {
    const area = scrollAreaRef.current
    if (area && followLatestRef.current) area.scrollTop = area.scrollHeight
  }, [messages, liveReply])

  // A conversation that belongs to no note keeps the open note's writeback affordances out of the panel.
  const boundNoteId = detached ? null : noteId
  const documentPending = opening !== null && history.activeSessionId === null
  const emptyConversation = Boolean(boundNoteId) && !messages.length && !liveReply && !history.loading
  const slot = documentPending ? openingSlot(surface) : chatSlot(history.activeSessionId, boundNoteId)
  draftContextRef.current = { slot, detached, boundNoteId }
  const composer = useChatComposer({
    slot,
    noteId: boundNoteId,
    openingSlot: openingSlot(surface),
    chat: activeChatRef.current,
    loading: history.loading,
    draftMoveFailed: activeChatRef.current.draftMoveFailed,
    source: currentSource,
    onRestoreSource: restoreUnsentSource,
  })
  composerRef.current = composer
  activeChatStateRef.current = activeChatRef.current
  const writeback = useChatWriteback(detached ? undefined : noteWriteback, boundNoteId)
  const inbox = useUnsentInbox({
    slot,
    messages: allMessages,
    sessionLoaded: !history.loading,
    liveTurnId: liveReply?.id ?? null,
    activeUnsentTurnId: unsent?.request.turnId ?? null,
    composer,
    refreshSession: (conversationId) => {
      if (activeChatRef.current.id === conversationId) void reload(conversationId)
    },
    openDeliveredNewChat: openDeliveredConversation,
  })

  // Remember which note each selection came from so a leftover selection of the previous note
  // stays out of the next note's input.
  useEffect(() => {
    if (!quotedContext || detached) {
      selectionOriginRef.current = null
      return
    }
    const signature = quoteSignatureOf(quotedContext, quotedContextVersion)
    const origin = selectionOriginRef.current
    if (!origin || origin.signature !== signature) {
      selectionOriginRef.current = { signature, noteId: boundNoteId }
    }
  }, [quotedContext, quotedContextVersion, detached, boundNoteId])

  const handleConfirmContext = useCallback(() => {
    if (!quotedContext) return
    confirmedQuotedSignatureRef.current = quoteSignatureOf(quotedContext, quotedContextVersion)
    composer.setQuote(quotedContext)
    onConfirmQuotedContext?.()
  }, [quotedContext, quotedContextVersion, composer, onConfirmQuotedContext])

  // The reader clicked "Add to chat", so the input takes focus at once, whether or not the
  // conversation history is still loading or the conversation is detached.
  useEffect(() => {
    if (!quotedContext) {
      focusedQuoteRef.current = null
      return
    }
    if (!autoConfirmQuotedContext) return
    const signature = quoteSignatureOf(quotedContext, quotedContextVersion)
    if (focusedQuoteRef.current === signature) return
    focusedQuoteRef.current = signature
    chatInputRef.current?.focus()
  }, [autoConfirmQuotedContext, quotedContext, quotedContextVersion])

  useEffect(() => {
    if (!autoConfirmQuotedContext || !quotedContext) return
    // Wait for the conversation so the quote then joins the draft of the conversation that opened.
    if (history.loading) return
    const signature = quoteSignatureOf(quotedContext, quotedContextVersion)
    if (confirmedQuotedSignatureRef.current === signature) return
    const origin = selectionOriginRef.current
    if (!detached && (!origin || origin.signature !== signature || origin.noteId !== boundNoteId)) return
    handleConfirmContext()
  }, [
    autoConfirmQuotedContext,
    quotedContext,
    quotedContextVersion,
    history.loading,
    detached,
    boundNoteId,
    handleConfirmContext,
  ])

  useEffect(() => {
    setStaleRetry(null)
  }, [slot, history.activeSessionId])

  // Reopen an edit draft of this slot once its history is loaded, dropping attachments the
  // server no longer has. An edit whose question is gone becomes an unsent question; a new-chat
  // slot has no loaded messages, so a leftover edit draft there becomes an unsent entry too.
  useEffect(() => {
    const chat = activeChatRef.current
    if (editChatRef.current !== chat) {
      editChatRef.current = chat
      editResumeRef.current = null
    }
    if (history.loading || !slot) {
      editResumeRef.current = null
      return
    }
    const sessionId = history.activeSessionId
    const key = `${slot}\u0000${sessionId}`
    if (editResumeRef.current === key) return
    const draft = readEditDraft(slot)
    if (!draft) return
    const conversationId = sessionId ?? draft.conversationId
    const liveEdit = composerRef.current?.editing
    if (liveEdit && liveEdit.conversationId === conversationId && liveEdit.messageId === draft.messageId) return
    editResumeRef.current = key
    if (!allMessagesRef.current.some((message) => message.id === draft.messageId)) {
      const saved = saveUnsent(slot, {
        turnId: randomUuid(),
        questionId: randomUuid(),
        conversationId,
        text: draft.text,
        quote: draft.quote,
        attachments: draft.attachments,
        editOf: draft.messageId,
        ...(currentSourceRef.current ? { source: currentSourceRef.current } : {}),
        savedAt: Date.now(),
      })
      if (saved) {
        writeEditDraft(slot, null)
        rememberContentSlot(boundNoteId, slot)
      }
      return
    }
    let active = true
    void filterExistingAttachments(draft.attachments).then((attachments) => {
      if (!active) return
      const missing = attachments.length !== draft.attachments.length
      const latest = readEditDraft(slot)
      const known = new Set([...draft.attachments.map((item) => item.id), ...attachments.map((item) => item.id)])
      const appended =
        latest && latest.conversationId === conversationId && latest.messageId === draft.messageId
          ? latest.attachments.filter((item) => !known.has(item.id))
          : []
      const resumed = composerRef.current?.resumeEdit({ ...draft, conversationId, attachments: [...attachments, ...appended] })
      if (resumed && missing) composerRef.current?.setAttachmentError('missing')
    })
    return () => {
      active = false
      if (editResumeRef.current === key) editResumeRef.current = null
    }
  }, [activeChatRef, slot, history.activeSessionId, history.loading, boundNoteId, allMessages, composer.editing])

  const applySelection = useCallback(
    (modelId: string, nextProvider: string, thinking: string) => {
      selectModel(modelId, nextProvider, thinking)
      saveModel(modelId, nextProvider, thinking)
      if (!unsent || !modelId) return
      unsent.request.model = modelId
      unsent.request.provider = nextProvider || undefined
      if (thinking) unsent.request.thinking = thinking
      else delete unsent.request.thinking
      const key = unsentSlotFor(unsent)
      const stored = readUnsent(key).find((entry) => entry.turnId === unsent.request.turnId)
      if (stored) saveUnsent(key, { ...stored, source: { model: modelId, provider: nextProvider, thinking } })
    },
    [saveModel, selectModel, unsent],
  )

  const handleModelSelect = useCallback(
    (modelId: string, nextProvider: string) => {
      const options = findModel(catalog.sources, nextProvider, modelId)?.thinking_options ?? []
      const thinking = options.some((option) => option.id === selectedThinking) ? selectedThinking : ''
      applySelection(modelId, nextProvider, thinking)
    },
    [applySelection, catalog.sources, selectedThinking],
  )

  const handleThinkingChange = useCallback(
    (thinking: string) => {
      applySelection(selectedModelId, provider, thinking)
    },
    [applySelection, provider, selectedModelId],
  )

  const handleSourceScopeChange = useCallback(
    (next: ChatSourceScope, options?: { pruned?: boolean }) => {
      const chat = activeChatRef.current
      const normalized = normalizeSourceScope(next)
      const nextScope = normalized ?? { note_ids: [], course_ids: [] }
      const previousScope = sourceScope
      setSourceScope(nextScope)
      void saveExtras({ resourceScope: normalized }).catch((error) => {
        captureError(error, 'chat-history-extras')
        if (activeChatRef.current !== chat) return
        if (!options?.pruned) {
          setSourceScope((current) =>
            current.note_ids.length === nextScope.note_ids.length &&
            current.course_ids.length === nextScope.course_ids.length &&
            current.note_ids.every((id, index) => id === nextScope.note_ids[index]) &&
            current.course_ids.every((id, index) => id === nextScope.course_ids[index])
              ? previousScope
              : current,
          )
        }
        setNotice(explainFailure('Could not save the source selection.', error, t))
      })
    },
    [activeChatRef, saveExtras, sourceScope, setNotice, t],
  )

  const handleSaveConversationInstruction = useCallback(
    async (instruction: string) => {
      const chat = activeChatRef.current
      await saveExtras({ customInstruction: instruction })
      if (activeChatRef.current === chat) setConversationInstruction(instruction)
    },
    [activeChatRef, saveExtras],
  )

  const handleResetConversationInstruction = useCallback(async () => {
    const chat = activeChatRef.current
    await saveExtras({ customInstruction: null })
    if (activeChatRef.current === chat) setConversationInstruction(null)
  }, [activeChatRef, saveExtras])

  const modelBlockReason =
    catalog.status === 'ready' && selectedModelId
      ? modelBlock(catalog.sources, 'chat', provider, selectedModelId)
      : null
  const canSend =
    Boolean(selectedModelId) &&
    catalog.status === 'ready' &&
    !modelBlockReason &&
    !isSending &&
    !history.loading &&
    !composer.uploading

  // Clear confirmed context
  const handleClearConfirmedContext = useCallback(() => {
    confirmedQuotedSignatureRef.current = null
    composer.setQuote(null)
  }, [composer])

  const selectionSignature = quotedContext && !detached ? quoteSignatureOf(quotedContext, quotedContextVersion) : null
  const selectionConfirmed =
    selectionSignature !== null && confirmedQuotedSignatureRef.current === selectionSignature
  const showQuotePopup = Boolean(
    quotedContext && selectionSignature !== null && !autoConfirmQuotedContext && !selectionConfirmed,
  )

  const handleFilesSelected = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? [])
      event.target.value = ''
      composer.addFiles(files)
    },
    [composer],
  )

  interface SendOptions {
    edit?: ChatMessage
    reply?: ChatMessage
    retry?: boolean
    rewriteOf?: string
    rewriteTarget?: string
    withoutImages?: boolean
    suggested?: boolean
  }

  function send(text: string, options: SendOptions = {}) {
    if (!text.trim() || !canSend) return
    const { edit, reply, retry, rewriteOf, rewriteTarget, withoutImages = false, suggested = false } = options
    const question = reply ? allMessages.find((message) => message.id === reply.parentId) : undefined
    if (reply && question?.role !== 'user') return
    const originalReply = edit ? allMessages.find((message) => message.parentId === edit.id) : undefined
    const legacyQuote = !detached && quotedText ? { text: quotedText, html: textToHtml(quotedText) } : null
    const inputQuote = composer.quote ?? (edit ? null : legacyQuote)
    const rewrite = rewriteOf !== undefined && !edit && !reply

    let attachments: ChatAttachment[]
    let messageQuoteText: string | undefined
    let entryQuote: QuotedContext | null = null
    let requestRewriteOf: string | undefined
    if (withoutImages) {
      if (!question) return
      attachments = (question.attachments ?? []).filter((file) => file.kind !== 'image')
      messageQuoteText = question.quotedText
      entryQuote = messageQuoteText ? { text: messageQuoteText, html: textToHtml(messageQuoteText) } : null
      requestRewriteOf = reply?.rewriteOf
    } else if (reply) {
      attachments = question?.attachments ?? []
      requestRewriteOf = reply.rewriteOf
    } else if (edit) {
      attachments = composer.readyAttachments
      messageQuoteText = inputQuote?.text
      entryQuote = inputQuote
      const unchanged = (inputQuote?.text ?? undefined) === edit.quotedText
      requestRewriteOf = unchanged ? originalReply?.rewriteOf : undefined
    } else if (rewrite) {
      attachments = composer.readyAttachments
      messageQuoteText = noteMarkdownToChatMarkers(rewriteOf)
      entryQuote = messageQuoteText ? { text: messageQuoteText, html: textToHtml(messageQuoteText) } : null
      requestRewriteOf = rewriteOf
    } else if (suggested) {
      attachments = []
    } else {
      attachments = composer.readyAttachments
      messageQuoteText = inputQuote?.text
      entryQuote = inputQuote
    }

    const bytes = attachments.reduce((sum, file) => sum + (file.kind === 'image' ? file.size : 0), 0)
    if (bytes > MAX_TOTAL_IMAGE_BYTES) {
      composer.setAttachmentError('size')
      return
    }

    const pending = unsent
    const replay = !withoutImages && retry && pending?.request.turnId === reply?.id ? pending : null
    // A new question after a submission failure continues from the last server-backed message.
    const seed = pending?.seed ?? allMessages
    const parent = edit
      ? edit.parentId
      : withoutImages
        ? (question?.parentId ?? null)
        : pending
          ? messages.findLast((message) => seed.some(({ id }) => id === message.id))?.id
          : messages.at(-1)?.id
    const userMessage: ChatMessage = {
      id: randomUuid(),
      role: 'user',
      content: text,
      timestamp: new Date(),
      parentId: parent ?? null,
      quotedText: messageQuoteText,
      ...(attachments.length ? { attachments: [...attachments] } : {}),
    }
    const extras = { resourceScope: normalizeSourceScope(sourceScope), customInstruction: conversationInstruction }
    const title = generateTitle(text) || 'New Chat'
    const chat = activeChatRef.current
    const request: SessionTurnRequest = {
      turnId: randomUuid(),
      model: selectedModelId,
      provider: provider || undefined,
      ...(selectedThinking ? { thinking: selectedThinking } : {}),
      rewriteOf: requestRewriteOf,
      ...buildChatRequestRouting({
        sourceScope: extras.resourceScope,
        documentScope: detached ? undefined : resourceScope,
        conversationInstruction,
      }),
      ...(!chat.id ? { create: { noteId: boundNoteId, title, ...extras } } : {}),
      ...(question && !withoutImages
        ? { parentId: question.id, replaceFrom: retry ? reply?.id : undefined }
        : { userMessage }),
    }
    const submission: Submission = replay ?? {
      request,
      seed,
      noteId: boundNoteId ?? null,
      title,
      extras,
      conversationId: chat.id ?? randomUuid(),
    }
    if (!start(submission)) return
    setStaleRetry(null)
    followLatestRef.current = true

    const { userMessage: outgoing } = submission.request
    if (outgoing) {
      const turnId = submission.request.turnId
      markTurnSubmitting(turnId)
      const key = unsentSlotFor(submission)
      const saved = replay ? readUnsent(key).find((entry) => entry.turnId === turnId) : undefined
      const savedQuote = replay
        ? (saved?.quote ??
          (outgoing.quotedText
            ? { text: outgoing.quotedText, html: textToHtml(outgoing.quotedText) }
            : null))
        : entryQuote
      const editOf = replay ? saved?.editOf : edit?.id
      const source: UnsentSource = saved?.source ?? {
        model: submission.request.model,
        provider: submission.request.provider ?? '',
        thinking: submission.request.thinking ?? '',
      }
      const written = saveUnsent(key, {
        turnId,
        questionId: saved?.questionId ?? outgoing.id,
        conversationId: submission.conversationId,
        text: outgoing.content,
        quote: savedQuote,
        attachments: outgoing.attachments ?? [],
        ...(editOf ? { editOf } : {}),
        source,
        savedAt: saved?.savedAt ?? Date.now(),
      })
      if (written) rememberContentSlot(submission.noteId, key)
    }

    const { parentId, replaceFrom } = submission.request
    const tree = replaceFrom ? removeSubtree(seed, replaceFrom) : seed
    const next = outgoing ? [...tree, outgoing] : tree
    setAllMessages(next)
    const questionId = outgoing?.id ?? parentId
    if (questionId) setBranchSelections((prev) => selectBranchPath(next, prev, questionId))
    if (outgoing) {
      if (rewrite && rewriteTarget) rewriteTargetsRef.current.set(outgoing.id, rewriteTarget)
      else if (edit) {
        const carried = rewriteTargetsRef.current.get(edit.id)
        if (requestRewriteOf && carried) rewriteTargetsRef.current.set(outgoing.id, carried)
      } else if (withoutImages && requestRewriteOf && question) {
        const carried = rewriteTargetsRef.current.get(question.id)
        if (carried) rewriteTargetsRef.current.set(outgoing.id, carried)
      }
    }
    if (edit) {
      composer.consume('all')
    } else if (rewrite) {
      composer.consume('text-and-attachments')
    } else if (!reply && !withoutImages && !suggested) {
      composer.consume('all')
      confirmedQuotedSignatureRef.current = null
      onClearQuote?.()
      onClearQuotedContext?.()
    }
  }

  const handleEditMessage = useCallback(
    (messageId: string) => {
      if (!canSend) return
      const target = messages.find((message) => message.id === messageId)
      if (!target || target.role !== 'user') return
      composer.beginEdit(target, activeChatRef.current.id ?? history.activeSessionId ?? '')
      document.getElementById('chat-input')?.focus()
    },
    [activeChatRef, canSend, composer, history.activeSessionId, messages],
  )

  function handleSend() {
    const editing = composer.editing
    if (!editing) return send(composer.text)
    const edit = allMessages.find((message) => message.id === editing.messageId && message.role === 'user')
    send(composer.text, edit ? { edit } : {})
  }

  function repeat(reply: ChatMessage, retry: boolean) {
    const question = allMessages.find((message) => message.id === reply.parentId)
    if (question) send(question.content, { reply, retry, rewriteOf: reply.rewriteOf })
  }

  const feedbackSequenceRef = useRef<Map<string, number>>(new Map())
  const handleFeedback = useCallback(
    async (messageId: string, rating: ChatFeedbackRating | null, reason?: string) => {
      const chat = activeChatRef.current
      const target = allMessages.find((message) => message.id === messageId)
      if (!target || target.role !== 'assistant') return
      const token = (feedbackSequenceRef.current.get(messageId) ?? 0) + 1
      feedbackSequenceRef.current.set(messageId, token)
      try {
        const chatId = chat.id
        if (!chatId || activeChatRef.current !== chat) return
        const saved =
          rating === null
            ? await clearMessageFeedback(chatId, messageId)
            : await setMessageFeedback(chatId, messageId, rating, reason)
        if (feedbackSequenceRef.current.get(messageId) !== token) return
        if (activeChatRef.current !== chat || chat.id !== chatId) return
        setAllMessages((prev) =>
          prev.map((message) => (message.id === messageId ? { ...message, feedback: saved } : message)),
        )
      } catch (error) {
        if (feedbackSequenceRef.current.get(messageId) !== token) return
        if (activeChatRef.current !== chat) return
        captureError(error, 'chat-feedback')
        setNotice(explainFailure('Could not save your feedback.', error, t))
      }
    },
    [activeChatRef, allMessages, setNotice, t],
  )

  const handleExportMarkdown = useCallback(async () => {
    const chat = activeChatRef.current
    const leafId = messages[messages.length - 1]?.id
    if (!leafId) return
    setExportNotice(null)
    try {
      const chatId = chat.id
      if (!chatId || activeChatRef.current !== chat) return
      const exported = await fetchConversationExport(chatId, leafId)
      if (activeChatRef.current !== chat || chat.id !== chatId) return
      downloadMarkdownFile(exported.fileName, exported.content)
    } catch (error) {
      if (activeChatRef.current !== chat) return
      captureError(error, 'chat-export')
      setExportNotice({ kind: 'error', action: 'Could not export this conversation.', cause: error })
    }
  }, [activeChatRef, messages])

  const handleSaveAsNote = useCallback(async () => {
    if (savingNoteRef.current) return
    const chat = activeChatRef.current
    const leafId = messages[messages.length - 1]?.id
    if (!leafId) return
    savingNoteRef.current = true
    setExportNotice(null)
    try {
      const chatId = chat.id
      if (!chatId || activeChatRef.current !== chat) return
      const saved = await saveConversationAsNote(chatId, leafId)
      if (activeChatRef.current !== chat || chat.id !== chatId) return
      const note: SavedChatNote = { taskId: saved.taskId, fileName: saved.fileName, title: saved.title }
      setExportNotice({ kind: 'status', note })
      onNoteSaved?.(note)
    } catch (error) {
      if (activeChatRef.current !== chat) return
      captureError(error, 'chat-save-note')
      setExportNotice({ kind: 'error', action: 'Could not save this note.', cause: error })
    } finally {
      savingNoteRef.current = false
    }
  }, [activeChatRef, messages, onNoteSaved])

  function handleRewriteSelected() {
    const paragraph = noteWriteback?.selectedParagraph()
    if (!paragraph) {
      writeback.noParagraphSelected()
      return
    }
    void send(buildRewritePrompt(composer.text), {
      rewriteOf: paragraph.markdown,
      rewriteTarget: paragraph.target,
    })
  }

  const questionTicks = useMemo(
    () => messages.filter((msg) => msg.role === 'user').map((msg) => ({ id: msg.id, text: msg.content })),
    [messages],
  )

  // The live reply joins the message list under its final id, so finishing it keeps the same bubble.
  const shownMessages: ReadonlyArray<ChatMessage> =
    liveReply &&
    messages.some((message) => message.id === liveReply.parentId) &&
    (liveReply.content || liveReply.steps.length > 0)
      ? [
          ...messages,
          {
            id: liveReply.id,
            role: 'assistant',
            content: liveReply.content,
            timestamp: new Date(),
            steps: liveReply.steps,
            ...(liveReply.sources ? { sources: liveReply.sources } : {}),
          },
        ]
      : messages
  // Only the last turn can be retried, and only while nothing is streaming.
  const lastMessage = messages[messages.length - 1]
  const retryableId = canSend && lastMessage?.status ? lastMessage.id : null
  const regenerateId = canSend && lastMessage?.role === 'assistant' && lastMessage.content ? lastMessage.id : null
  const canExport =
    !unsent && history.activeSessionId !== null && lastMessage !== undefined && !isSending && !history.loading
  const branchFor = (msg: ChatMessage): BranchNavigation | undefined => {
    const info = chatTree.branch.get(msg.id)
    if (!info || info.siblings.length <= 1) return undefined
    const choose = (siblingId: string) => setBranchSelections((prev) => selectBranch(prev, info.parentKey, siblingId))
    return {
      index: info.index + 1,
      count: info.siblings.length,
      disabled: isSending,
      onPrevious: () => choose(info.siblings[info.index - 1].id),
      onNext: () => choose(info.siblings[info.index + 1].id),
    }
  }
  const liveToolRunning = liveReply?.steps.some((step) => step.kind === 'tool' && step.status === 'running') ?? false
  const liveStatus =
    liveReply && !liveReply.content && !liveToolRunning
      ? liveReply.status === 'queued'
        ? t('Waiting for other replies to finish…')
        : liveReply.steps.length > 0
          ? t('Writing the answer…')
          : t('Thinking…')
      : null

  const sendWithoutImagesFor = (msg: ChatMessage): (() => void) | undefined => {
    if (msg.role !== 'assistant' || msg.status !== 'failed' || msg.id !== retryableId) return undefined
    const question = allMessages.find((message) => message.id === msg.parentId)
    if (!question || question.role !== 'user') return undefined
    if (!(question.attachments ?? []).some((file) => file.kind === 'image')) return undefined
    if (unsent?.request.turnId === msg.id || inbox.entries.some((entry) => entry.turnId === msg.id)) return undefined
    return () => send(question.content, { reply: msg, retry: false, withoutImages: true })
  }

  const staleReply = staleRetry?.replyId
    ? allMessages.find((message) => message.id === staleRetry.replyId)
    : undefined

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // Skip when IME is composing (e.g. Chinese/Japanese/Korean input selecting candidates)
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (loadingForSend) {
        if (history.openingSession || composer.text.trim()) setLoadingBlockedSend(true)
        return
      }
      handleSend()
    }
  }

  return (
    <div className="flex h-full min-w-0 flex-col overflow-y-auto overflow-x-hidden bg-background">
      {/* Chat Header */}
      <ChatHeader
        sessions={history.sessions}
        activeSessionId={history.activeSessionId}
        onSelectSession={history.selectSession}
        onNewChat={history.newChat}
        onRenameSession={history.renameSession}
        onDeleteSession={history.deleteSession}
        onExportMarkdown={canExport ? () => void handleExportMarkdown() : undefined}
        onSaveAsNote={canExport ? () => void handleSaveAsNote() : undefined}
        onOpenInstructions={() => setInstructionsOpen(true)}
        hasCustomInstruction={Boolean(conversationInstruction)}
        onCustomizeSuggestedPrompts={() => navigate(settingsSectionUrl('ai', 'suggested-prompts'))}
      />

      {/* Messages Area */}
      <div ref={panelRef} className="relative flex min-h-24 min-w-0 flex-1 flex-col">
        <QuestionTickRail questions={questionTicks} scrollRef={scrollAreaRef} scopeRef={panelRef} />
        <div
          ref={scrollAreaRef}
          onScroll={handleMessagesScroll}
          className="min-w-0 flex-1 space-y-6 overflow-y-auto overflow-x-hidden p-4"
        >
          {shownMessages.map((msg) => {
            const onRetry = msg.id === retryableId ? () => repeat(msg, true) : undefined
            const onSendWithoutImages = sendWithoutImagesFor(msg)
            const branch = branchFor(msg)
            if (msg.status === 'failed' && !msg.content) {
              return (
                <div key={msg.id} className="flex min-w-0 flex-col gap-2">
                  {msg.steps && msg.steps.length > 0 && <AgentStepTrail steps={msg.steps} />}
                  <ChatErrorBubble
                    type={msg.errorKind === 'insufficient_tokens' ? 'insufficient_tokens' : 'generic'}
                    message={msg.error}
                    onGetTokens={() => navigate('/tokens')}
                    onRetry={onRetry}
                    onSendWithoutImages={onSendWithoutImages}
                    branch={branch}
                    t={t}
                  />
                </div>
              )
            }
            const bubble = (
              <MessageBubble
                key={msg.id}
                role={msg.role}
                content={msg.content}
                quotedText={msg.quotedText}
                attachments={msg.attachments}
                sources={msg.sources}
                truncated={msg.truncated}
                outputTruncated={msg.outputTruncated}
                steps={msg.steps}
                status={msg.status}
                error={msg.error}
                onRetry={onRetry}
                onRegenerate={msg.id === regenerateId ? () => repeat(msg, false) : undefined}
                onEdit={
                  msg.role === 'user' && canSend && msg.id !== composer.editing?.messageId
                    ? () => handleEditMessage(msg.id)
                    : undefined
                }
                branch={branch}
                feedback={msg.feedback}
                usage={msg.usage}
                onFeedback={
                  msg.role === 'assistant' &&
                  msg.content &&
                  history.activeSessionId !== null &&
                  !isSending &&
                  !history.loading
                    ? (rating, reason) => void handleFeedback(msg.id, rating, reason)
                    : undefined
                }
                isStreaming={msg.id === liveReply?.id}
                rewriteOf={msg.rewriteOf}
                onInsertIntoNote={writeback.enabled ? writeback.insertAnswer : undefined}
                onApplyAsEdit={
                  writeback.enabled
                    ? (original, answer) =>
                        writeback.openSuggestion(
                          original,
                          answer,
                          msg.parentId ? rewriteTargetsRef.current.get(msg.parentId) : undefined,
                        )
                    : undefined
                }
              />
            )
            if (msg.status === 'failed' && msg.errorKind === 'insufficient_tokens') {
              return (
                <div key={msg.id} className="flex min-w-0 flex-col gap-2">
                  {bubble}
                  <button
                    type="button"
                    onClick={() => navigate('/tokens')}
                    className={cn(controlPrimaryButton, 'self-start')}
                  >
                    {t('insufficient_balance_get_tokens')}
                  </button>
                </div>
              )
            }
            if (onSendWithoutImages) {
              return (
                <div key={msg.id} className="flex min-w-0 flex-col gap-2">
                  {bubble}
                  <button
                    type="button"
                    onClick={onSendWithoutImages}
                    className={cn(controlChip, 'self-start')}
                  >
                    {t('Send without images')}
                  </button>
                </div>
              )
            }
            // Each question is a jump target for the question tick rail.
            return msg.role === 'user' ? (
              <div key={msg.id} data-question-id={msg.id} className="min-w-0">
                {bubble}
              </div>
            ) : (
              bubble
            )
          })}
          {liveStatus && <TypingIndicator label={liveStatus} />}
        </div>
        {showJumpToLatest && (
          <Tooltip>
            <button
              type="button"
              onClick={jumpToLatest}
              className={cn(controlIconButton, 'absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md')}
              aria-label={t('Scroll to latest')}
            >
              <ArrowDown aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>

      {emptyConversation && (
        <SuggestedQuestions
          documentMarkdown={documentMarkdown}
          canSend={canSend}
          onSend={(question) => void send(question, { suggested: true })}
          onOpenSettings={() => navigate(settingsSectionUrl('ai', 'suggested-prompts'))}
        />
      )}

      {/* Input Area */}
      <div className="min-w-0 shrink-0 bg-card p-4">
        <UnsentQuestionList
          items={inbox.items}
          disabled={history.loading}
          onRestore={(turnId) => void inbox.restore(turnId)}
          onDiscard={(turnId) => void inbox.discard(turnId)}
        />

        {showQuotePopup && quotedContext && (
          <QuotedContextPopup
            context={quotedContext}
            onContextChange={onUpdateQuotedContext}
            onConfirm={handleConfirmContext}
            onDismiss={() => onClearQuotedContext?.()}
          />
        )}

        {staleRetry && (
          <p
            role="status"
            className="mb-2 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs text-foreground ring-1 ring-inset ring-border"
          >
            {t(
              'This reply already has newer messages from another window. The conversation was reloaded and nothing was removed.',
            )}
            {staleReply && (
              <button
                type="button"
                onClick={() => repeat(staleReply, false)}
                disabled={!canSend}
                className={cn(controlChip, 'ml-2 align-middle')}
              >
                {t('Answer again in a new branch')}
              </button>
            )}
          </p>
        )}

        {(history.notice || composer.draftRestoreFailed || composer.draftSaveFailed) && (
          <p
            role="alert"
            className="mb-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20"
          >
            {[
              history.notice,
              composer.draftRestoreFailed && t('Could not restore earlier chat drafts. Reload to retry.'),
              composer.draftSaveFailed && t('Could not save this draft. Copy your text before leaving.'),
            ]
              .filter(Boolean)
              .join(' ')}
          </p>
        )}

        {exportNotice && (
          <p
            role={exportNotice.kind === 'error' ? 'alert' : 'status'}
            className={cn(
              'mb-2 rounded-lg px-3 py-2 text-xs ring-1 ring-inset',
              exportNotice.kind === 'error'
                ? 'bg-destructive/10 text-destructive ring-destructive/20'
                : 'bg-foreground/[0.04] text-foreground ring-border',
            )}
          >
            {exportNotice.kind === 'error'
              ? explainFailure(exportNotice.action, exportNotice.cause, t)
              : t('Saved as note')}
            {exportNotice.kind === 'status' && onOpenNote && (
              <button
                type="button"
                onClick={() => onOpenNote(exportNotice.note)}
                className="ml-2 font-medium underline underline-offset-2"
              >
                {t('Open note')}
              </button>
            )}
          </p>
        )}

        {writeback.notice && (
          <p
            role="status"
            className="mb-2 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs text-foreground ring-1 ring-inset ring-border"
          >
            {writeback.notice}
          </p>
        )}

        <DefaultModelNotice model={selectedModelId} />

        {catalog.status === 'failed' && (
          <p
            role="alert"
            className="mb-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20"
          >
            {explainError(catalog.error || t('Failed to load models'), t)}
            <button
              type="button"
              onClick={() => void catalog.refresh()}
              className={cn(controlChip, 'ml-2 align-middle')}
            >
              {t('Retry')}
            </button>
          </p>
        )}

        {modelBlockReason && (
          <p
            role="alert"
            className="mb-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20"
          >
            {blockNotice(modelBlockReason, t)}
          </p>
        )}

        {opening?.failed && documentPending && (
          <p
            role="alert"
            className="mb-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20"
          >
            {surface === 'paper'
              ? t('Your papers could not be loaded, so messages cannot be sent yet. What you type here is kept.')
              : t('Your notes could not be loaded, so messages cannot be sent yet. What you type here is kept.')}
            <button type="button" onClick={opening.retry} className={cn(controlChip, 'ml-2 align-middle')}>
              {t('Retry')}
            </button>
          </p>
        )}

        {loadingForSend && loadingBlockedSend && !(opening?.failed && documentPending) && (
          <p
            role="status"
            className="mb-2 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs text-foreground ring-1 ring-inset ring-border"
          >
            {documentPending
              ? surface === 'paper'
                ? t(
                    'Your message was not sent because your papers are still loading. Press Enter again when they finish.',
                  )
                : t(
                    'Your message was not sent because your notes are still loading. Press Enter again when they finish.',
                  )
              : history.loading
                ? t(
                    'Your message was not sent because the chat history is still loading. Press Enter again when it finishes.',
                  )
                : t(
                    'Your message was not sent because your default model is still loading. Press Enter again when it finishes.',
                  )}
          </p>
        )}

        {writeback.enabled && (
          <div className="mb-2 flex">
            <button
              type="button"
              className={controlChip}
              onClick={handleRewriteSelected}
              disabled={!canSend}
            >
              {t('Rewrite selected paragraph')}
            </button>
          </div>
        )}

        {composer.editing && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs text-foreground ring-1 ring-inset ring-border">
            <span>{t('Editing message')}</span>
            <button type="button" className={controlChip} onClick={composer.cancelEdit} disabled={isSending}>
              {t('Cancel')}
            </button>
          </div>
        )}

        <QuotedContextBadge
          confirmedContext={composer.quote}
          onClearConfirmedContext={handleClearConfirmedContext}
          onUpdateConfirmedContext={composer.setQuote}
          quotedText={quotedText}
          onClearQuote={onClearQuote}
          hasQuotedContext={!!quotedContext && !detached}
        />

        {(composer.attachments.length > 0 || composer.attachmentError) && (
          <div className="mb-2 space-y-1.5">
            {composer.attachments.length > 0 && (
              <ul className="flex flex-wrap gap-1.5" aria-label={t('Attachments')} data-testid="pending-attachments">
                {composer.attachments.map((item) => (
                  <li
                    key={item.localId}
                    data-testid="pending-attachment"
                    className="inline-flex max-w-[240px] items-center gap-1.5 rounded-md bg-foreground/[0.06] py-1 pl-2 pr-1 text-xs text-foreground/80 ring-1 ring-inset ring-foreground/10"
                  >
                    {item.status === 'uploading' ? (
                      <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                    ) : (
                      <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span {...contentLabel(item.name)} className="truncate">
                      {item.name}
                    </span>
                    {item.status === 'uploading' && (
                      <span className="shrink-0 text-muted-foreground">{t('Uploading...')}</span>
                    )}
                    <Tooltip>
                      <button
                        type="button"
                        onClick={() => composer.removeAttachment(item.localId)}
                        disabled={isSending}
                        aria-label={`${t('Remove attachment')} ${item.name}`}
                        className={cn(
                          'rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50',
                          focusRing,
                        )}
                      >
                        <X className="size-3" aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </li>
                ))}
              </ul>
            )}
            {composer.attachments.length > 0 && (
              <p className="text-[11px] text-muted-foreground" data-testid="attachment-allowance">
                {`${Math.max(0, MAX_CHAT_ATTACHMENTS - composer.attachments.length)}/${MAX_CHAT_ATTACHMENTS} ${t('remaining')}`}
              </p>
            )}
            {composer.attachmentError && (
              <p
                role="alert"
                className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20"
              >
                {composer.attachmentError === 'count'
                  ? t('You can attach at most {{count}} files per message.', { count: MAX_CHAT_ATTACHMENTS })
                  : composer.attachmentError === 'size'
                    ? t('Total image attachment size is too large')
                    : composer.attachmentError === 'missing'
                      ? t('Some attachments are no longer available and were removed.')
                      : `${t('Could not upload')} ${composer.attachmentError.name}: ${
                          explainError(composer.attachmentError.cause, t) || t('Could not upload this file.')
                        }`}
              </p>
            )}
          </div>
        )}

        <ComposerShell
          model={
            <UserModelSelector
              purpose="chat"
              selectedModel={selectedModelId}
              selectedProvider={provider}
              selectedThinking={selectedThinking}
              onModelSelect={handleModelSelect}
              variant="composer"
            />
          }
          effort={
            <ThinkingSelector
              model={selectedModelId}
              provider={provider}
              value={selectedThinking}
              onChange={handleThinkingChange}
              disabled={history.loading}
            />
          }
          sources={
            <ChatScopeSelector
              scope={sourceScope}
              onChange={handleSourceScopeChange}
              disabled={history.loading || isSending}
            />
          }
          actions={
            isSending ? (
              <Tooltip>
                <button
                  type="button"
                  onClick={stop}
                  className={cn(controlPrimaryButton, 'size-8 px-0 [@media(pointer:coarse)]:size-10')}
                  aria-label={t('Stop generating')}
                >
                  <Square className="fill-current" aria-hidden="true" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip shortcut="Enter">
                <button
                  onClick={handleSend}
                  disabled={!composer.text.trim() || !canSend}
                  className={cn(controlPrimaryButton, 'size-8 px-0 [@media(pointer:coarse)]:size-10')}
                  aria-label={t('Send message')}
                >
                  <ArrowUp aria-hidden="true" />
                </button>
              </Tooltip>
            )
          }
        >
          <Tooltip>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={history.loading && !documentPending}
              className={cn(controlBandButton, 'size-8')}
              aria-label={t('Attach files')}
            >
              <Paperclip aria-hidden="true" />
            </button>
          </Tooltip>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            data-testid="chat-attachment-input"
            onChange={handleFilesSelected}
          />
          <textarea
            ref={chatInputRef}
            id="chat-input"
            name="chat-input"
            value={history.openingSession ? '' : composer.text}
            readOnly={history.openingSession}
            onChange={(e) => {
              if (!history.openingSession) composer.setText(e.target.value)
            }}
            onKeyDown={handleKeyDown}
            placeholder={t('Ask anything...')}
            className={cn(
              controlFieldInner,
              'h-auto min-h-[32px] max-h-[300px] flex-1 resize-y border-none px-1 py-1.5 focus:outline-none focus:ring-0',
            )}
            rows={1}
          />
        </ComposerShell>
      </div>

      {writeback.pending && (
        <NoteEditDiffDialog
          original={writeback.pending.original}
          suggestion={writeback.pending.replacement}
          busy={writeback.accepting}
          message={writeback.pending.message}
          acceptable={!writeback.pending.stale}
          onAccept={writeback.accept}
          onReject={writeback.reject}
        />
      )}

      {instructionsOpen && (
        <ChatInstructionsDialog
          conversationInstruction={conversationInstruction}
          onSave={handleSaveConversationInstruction}
          onReset={handleResetConversationInstruction}
          onClose={() => setInstructionsOpen(false)}
        />
      )}
    </div>
  )
}
