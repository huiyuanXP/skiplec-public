import { apiService } from './api'
import type {
  ChatResourceScope,
  ChatSourceScope,
  Conversation,
  ConversationMessage,
  ConversationMessageFeedback,
  ConversationMessageInput,
  ConversationSummary,
  StartTurnRequest,
} from './api'
import { toAgentTurn, type AgentTurn } from './agentTurns'
import { ApiError } from './api/client'
import { captureError } from '../lib/errors'
import { randomUuid } from '../lib/uuid'
import {
  COMPOSITE_NOTE_ID,
  hasLegacyNoteConflict,
  loadLegacyNoteIds,
  resolveLegacyNoteId,
  type LegacyNoteIds,
} from './legacyNoteId'
import type { ChatFeedbackRating, ChatMessage, ChatMessageFeedback, ChatSession, ChatSessionSummary } from '../types'
import { normalizeTokenCost, normalizeTokenCount } from '../lib/tokenUsage'

/** Chat history lives on the server (`/api/conversations`); this module maps it to the chat panel's types. */

/** The id of the greeting message the panel shows in an empty conversation; it is never stored. */
export const WELCOME_MESSAGE_ID = '1'

/** Maximum number of messages the server accepts in one create or append request. */
const MAX_MESSAGES_PER_REQUEST = 100
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const LEGACY_STORAGE_KEY = 'swl_chat_sessions'

function toSummary(conversation: ConversationSummary): ChatSessionSummary {
  return {
    id: conversation.id,
    noteId: conversation.note_id ?? '',
    title: conversation.title,
    model: conversation.model,
    ...(conversation.provider ? { provider: conversation.provider } : {}),
    ...(conversation.thinking ? { thinking: conversation.thinking } : {}),
    messageCount: conversation.message_count,
    createdAt: Date.parse(conversation.date),
    updatedAt: Date.parse(conversation.updated_at),
    ...(conversation.resource_scope ? { resourceScope: conversation.resource_scope } : {}),
    ...(conversation.custom_instruction ? { customInstruction: conversation.custom_instruction } : {}),
  }
}

function toUsage(usage: ConversationMessage['usage']): ChatMessage['usage'] {
  if (!usage) return undefined
  const cost = normalizeTokenCost(usage.cost)
  return {
    promptTokens: normalizeTokenCount(usage.prompt_tokens),
    completionTokens: normalizeTokenCount(usage.completion_tokens),
    ...(cost !== undefined ? { cost } : {}),
  }
}

function toFeedback(response: ConversationMessageFeedback): ChatMessageFeedback | undefined {
  if (!response.rating) return undefined
  return {
    rating: response.rating,
    ...(response.reason ? { reason: response.reason } : {}),
  }
}

export function toMessage(message: ConversationMessage): ChatMessage {
  const usage = toUsage(message.usage)
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    timestamp: new Date(message.timestamp),
    ...(message.parent_id !== undefined ? { parentId: message.parent_id } : {}),
    ...(usage ? { usage } : {}),
    ...(message.feedback_rating
      ? {
          feedback: {
            rating: message.feedback_rating,
            ...(message.feedback_reason ? { reason: message.feedback_reason } : {}),
          },
        }
      : {}),
    ...(message.quoted_text ? { quotedText: message.quoted_text } : {}),
    ...(message.model ? { model: message.model } : {}),
    ...(message.provider ? { provider: message.provider } : {}),
    ...(message.steps && message.steps.length > 0 ? { steps: message.steps } : {}),
    ...(message.rewrite_of ? { rewriteOf: message.rewrite_of } : {}),
    ...(message.status ? { status: message.status } : {}),
    ...(message.error ? { error: message.error } : {}),
    ...(message.error_kind ? { errorKind: message.error_kind } : {}),
    ...(message.attachments && message.attachments.length > 0 ? { attachments: message.attachments } : {}),
    ...(message.sources && message.sources.length > 0 ? { sources: message.sources } : {}),
    ...(message.truncated ? { truncated: true } : {}),
    ...(message.output_truncated ? { outputTruncated: true } : {}),
  }
}

function toSession(conversation: Conversation): ChatSession {
  return {
    id: conversation.id,
    noteId: conversation.note_id ?? '',
    title: conversation.title,
    model: conversation.model,
    ...(conversation.provider ? { provider: conversation.provider } : {}),
    ...(conversation.thinking ? { thinking: conversation.thinking } : {}),
    createdAt: Date.parse(conversation.date),
    updatedAt: Date.parse(conversation.updated_at),
    messages: conversation.messages.map(toMessage),
    ...(conversation.resource_scope ? { resourceScope: conversation.resource_scope } : {}),
    ...(conversation.custom_instruction ? { customInstruction: conversation.custom_instruction } : {}),
  }
}

function toMessageInput(message: ChatMessage): ConversationMessageInput {
  const usageCost = message.usage ? normalizeTokenCost(message.usage.cost) : undefined
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    created_at: message.timestamp.toISOString(),
    ...(message.parentId !== undefined ? { parent_id: message.parentId } : {}),
    ...(message.quotedText ? { quoted_text: message.quotedText } : {}),
    ...(message.model ? { model: message.model } : {}),
    ...(message.provider ? { provider: message.provider } : {}),
    ...(message.steps && message.steps.length > 0 ? { steps: [...message.steps] } : {}),
    ...(message.rewriteOf ? { rewrite_of: message.rewriteOf } : {}),
    ...(message.status ? { status: message.status } : {}),
    ...(message.error ? { error: message.error } : {}),
    ...(message.errorKind ? { error_kind: message.errorKind } : {}),
    ...(message.attachments && message.attachments.length > 0 ? { attachments: [...message.attachments] } : {}),
    ...(message.sources && message.sources.length > 0 ? { sources: [...message.sources] } : {}),
    ...(message.truncated ? { truncated: true } : {}),
    ...(message.outputTruncated ? { output_truncated: true } : {}),
    ...(message.usage
      ? {
          usage: {
            prompt_tokens: normalizeTokenCount(message.usage.promptTokens),
            completion_tokens: normalizeTokenCount(message.usage.completionTokens),
            ...(usageCost !== undefined ? { cost: usageCost } : {}),
          },
        }
      : {}),
  }
}

/** Orders a tree so every parent precedes its children while preserving the input order among siblings. */
function parentFirstMessages(messages: ReadonlyArray<ChatMessage>): ChatMessage[] {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const ordered: ChatMessage[] = []
  const emitted = new Set<string>()
  for (const message of messages) {
    if (emitted.has(message.id)) continue
    const pending: ChatMessage[] = []
    const visiting = new Set<string>()
    let current: ChatMessage | undefined = message
    while (current && !emitted.has(current.id) && !visiting.has(current.id)) {
      visiting.add(current.id)
      pending.push(current)
      current = current.parentId ? byId.get(current.parentId) : undefined
    }
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const item = pending[index]
      if (emitted.has(item.id)) continue
      emitted.add(item.id)
      ordered.push(item)
    }
  }
  return ordered
}

function storableMessages(messages: ReadonlyArray<ChatMessage>): ChatMessage[] {
  return parentFirstMessages(messages.filter((message) => message.id !== WELCOME_MESSAGE_ID))
}

function chunksOf(messages: ReadonlyArray<ChatMessage>): ChatMessage[][] {
  const chunks: ChatMessage[][] = []
  for (let index = 0; index < messages.length; index += MAX_MESSAGES_PER_REQUEST) {
    chunks.push(messages.slice(index, index + MAX_MESSAGES_PER_REQUEST))
  }
  return chunks
}

/** Thrown when a new conversation was stored but a later message batch failed; the remaining messages can be replayed. */
export class PartialSessionCreateError extends Error {
  readonly session: ChatSession
  readonly remainingMessages: ReadonlyArray<ChatMessage>
  readonly cause: unknown

  constructor(session: ChatSession, remainingMessages: ReadonlyArray<ChatMessage>, cause: unknown) {
    super('The conversation was created but its remaining messages could not be saved.')
    this.name = 'PartialSessionCreateError'
    this.session = session
    this.remainingMessages = remainingMessages
    this.cause = cause
  }
}

/** The conversations of a note, most recently updated first (at most 50 per user exist). */
export async function getSessionsForNote(noteId: string): Promise<ChatSessionSummary[]> {
  const conversations = await apiService.listConversations({ noteId })
  return conversations.filter((entry) => entry.note_id === noteId).map(toSummary)
}

/** A conversation with its latest messages, or `null` when it no longer exists. */
export async function getSession(id: string): Promise<(ChatSession & { activeTurn: AgentTurn | null }) | null> {
  try {
    const conversation = await apiService.getConversation(id)
    return {
      ...toSession(conversation),
      activeTurn: conversation.active_turn ? toAgentTurn(conversation.active_turn) : null,
    }
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) return null
    throw error
  }
}

export type SessionTurnRequest = {
  turnId: string
  model: string
  provider?: string | null
  thinking?: string | null
  rewriteOf?: string
  documentScope?: ChatResourceScope | null
  resourceScope?: ChatSourceScope | null
  customInstruction?: string | null
  create?: {
    noteId?: string | null
    title: string
    resourceScope?: ChatSourceScope | null
    customInstruction?: string | null
  }
} & (
  | { userMessage: ChatMessage; parentId?: never; replaceFrom?: never }
  | { userMessage?: never; parentId: string; replaceFrom?: string }
)

export async function startSessionTurn(
  conversationId: string,
  request: SessionTurnRequest,
  signal?: AbortSignal,
): Promise<{ turn: AgentTurn; conversation: ChatSessionSummary }> {
  const { userMessage, create } = request
  const body: StartTurnRequest = {
    turn_id: request.turnId,
    model: request.model,
    provider: request.provider,
    thinking: request.thinking,
    rewrite_of: request.rewriteOf,
    document_scope: request.documentScope,
    resource_scope: request.resourceScope,
    custom_instruction: request.customInstruction,
    create: create && {
      title: create.title,
      ...(create.noteId ? { note_id: create.noteId, note_id_format: 'canonical' } : {}),
      resource_scope: create.resourceScope,
      custom_instruction: create.customInstruction,
    },
    ...(userMessage
      ? {
          user_message: {
            id: userMessage.id,
            content: userMessage.content,
            parent_id: userMessage.parentId === WELCOME_MESSAGE_ID ? null : userMessage.parentId,
            quoted_text: userMessage.quotedText,
            attachments: userMessage.attachments,
          },
        }
      : { parent_id: request.parentId, replace_from: request.replaceFrom }),
  }
  const { turn, conversation } = await apiService.startTurn(conversationId, body, signal)
  return { turn, conversation: toSummary(conversation) }
}

/** Creates a conversation for a note together with the messages of its first turn. */
export async function createSession(
  noteId: string | null,
  first: {
    title: string
    model?: string
    provider?: string
    thinking?: string
    messages: ReadonlyArray<ChatMessage>
    rebuild?: boolean
    resourceScope?: ChatSourceScope | null
    customInstruction?: string | null
  },
): Promise<ChatSession> {
  const prepared = storableMessages(first.messages)
  const chunks = chunksOf(prepared)
  const created = await apiService.createConversation({
    title: first.title,
    // A conversation with no owning note omits note_id entirely.
    ...(noteId ? { note_id: noteId } : {}),
    ...(first.model ? { model: first.model } : {}),
    ...(first.provider !== undefined ? { provider: first.provider } : {}),
    ...(first.thinking !== undefined ? { thinking: first.thinking } : {}),
    ...(first.rebuild ? { rebuild: true } : {}),
    ...(first.resourceScope !== undefined ? { resource_scope: first.resourceScope } : {}),
    ...(first.customInstruction !== undefined ? { custom_instruction: first.customInstruction } : {}),
    messages: (chunks[0] ?? []).map(toMessageInput),
  })
  const session = toSession(created)
  for (let index = 1; index < chunks.length; index += 1) {
    try {
      await apiService.appendConversationMessages(session.id, {
        messages: chunks[index].map(toMessageInput),
      })
    } catch (error) {
      throw new PartialSessionCreateError(session, chunks.slice(index).flat(), error)
    }
  }
  return chunks.length > 1 ? { ...session, messages: prepared } : session
}

/** Appends a finished turn; `replaceFrom` is the message id of the failed turn a retry replaces. */
export async function appendTurn(
  id: string,
  messages: ReadonlyArray<ChatMessage>,
  options: { title?: string; model?: string; replaceFrom?: string } = {},
): Promise<ChatSessionSummary> {
  const chunks = chunksOf(storableMessages(messages))
  if (chunks.length === 0) {
    return toSummary(
      await apiService.appendConversationMessages(id, {
        messages: [],
        ...(options.title ? { title: options.title } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.replaceFrom ? { replace_from: options.replaceFrom } : {}),
      }),
    )
  }
  let saved: ConversationSummary | null = null
  for (let index = 0; index < chunks.length; index += 1) {
    saved = await apiService.appendConversationMessages(id, {
      messages: chunks[index].map(toMessageInput),
      ...(index === 0
        ? {
            ...(options.title ? { title: options.title } : {}),
            ...(options.model ? { model: options.model } : {}),
            ...(options.replaceFrom ? { replace_from: options.replaceFrom } : {}),
          }
        : {}),
    })
  }
  return toSummary(saved as ConversationSummary)
}

export async function renameSession(id: string, title: string): Promise<void> {
  await apiService.updateConversation(id, { title })
}

export async function setSessionModel(
  id: string,
  model: string,
  provider = '',
  thinking = '',
): Promise<void> {
  await apiService.updateConversation(id, { model, provider, thinking })
}

/** Stores a conversation's source selection and custom instruction (`null` clears each field). */
export async function setSessionExtras(
  id: string,
  extras: { resourceScope?: ChatSourceScope | null; customInstruction?: string | null },
): Promise<void> {
  const body: { resource_scope?: ChatSourceScope | null; custom_instruction?: string | null } = {}
  if (extras.resourceScope !== undefined) body.resource_scope = extras.resourceScope
  if (extras.customInstruction !== undefined) body.custom_instruction = extras.customInstruction
  if (body.resource_scope === undefined && body.custom_instruction === undefined) return
  await apiService.updateConversation(id, body)
}

export async function deleteSession(id: string): Promise<void> {
  await apiService.deleteConversation(id)
}

/** Stores the reader's like or dislike of an assistant reply; `undefined` clears it. */
export async function setMessageFeedback(
  conversationId: string,
  messageId: string,
  rating: ChatFeedbackRating,
  reason?: string,
): Promise<ChatMessageFeedback | undefined> {
  const response = await apiService.setConversationMessageFeedback(conversationId, messageId, {
    rating,
    ...(reason ? { reason } : {}),
  })
  return toFeedback(response)
}

/** Removes the reader's feedback from an assistant reply. */
export async function clearMessageFeedback(
  conversationId: string,
  messageId: string,
): Promise<ChatMessageFeedback | undefined> {
  return toFeedback(await apiService.clearConversationMessageFeedback(conversationId, messageId))
}

/** The branch ending at `leafId` as a Markdown file (file name and text). */
export async function exportConversation(id: string, leafId: string): Promise<{ fileName: string; content: string }> {
  const exported = await apiService.exportConversation(id, leafId)
  return { fileName: exported.file_name, content: exported.content }
}

/** Saves the branch ending at `leafId` as a new Markdown note in the user's notes. */
export async function saveConversationAsNote(
  id: string,
  leafId: string,
): Promise<{ taskId: string; fileName: string; title: string }> {
  const note = await apiService.saveConversationAsNote(id, leafId)
  return { taskId: note.task_id, fileName: note.file_name, title: note.title }
}

export function generateTitle(firstUserMessage: string): string {
  const trimmed = firstUserMessage.trim()
  if (trimmed.length <= 40) return trimmed
  return trimmed.slice(0, 40) + '...'
}

// ---------------------------------------------------------------------------------------------------------------
// One-time import of the browser-only history that earlier versions kept in localStorage.

interface LegacyMessage {
  id?: unknown
  role?: unknown
  content?: unknown
  timestamp?: unknown
  quotedText?: unknown
  steps?: unknown
  rewriteOf?: unknown
  status?: unknown
  error?: unknown
  errorKind?: unknown
}

interface LegacySession {
  id?: unknown
  noteId?: unknown
  title?: unknown
  messages?: unknown
  updatedAt?: unknown
}

function legacyMessageInput(message: LegacyMessage): ConversationMessageInput | null {
  if (typeof message?.id !== 'string' || !MESSAGE_ID_PATTERN.test(message.id)) {
    return null
  }
  if ((message.role !== 'user' && message.role !== 'assistant') || typeof message.content !== 'string') return null
  const timestamp = typeof message.timestamp === 'string' ? new Date(message.timestamp) : null
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    ...(timestamp && !Number.isNaN(timestamp.getTime()) ? { created_at: timestamp.toISOString() } : {}),
    ...(typeof message.quotedText === 'string' && message.quotedText ? { quoted_text: message.quotedText } : {}),
    ...(Array.isArray(message.steps) && message.steps.length > 0
      ? { steps: message.steps as ConversationMessageInput['steps'] }
      : {}),
    ...(typeof message.rewriteOf === 'string' && message.rewriteOf ? { rewrite_of: message.rewriteOf } : {}),
    ...(message.status === 'failed' || message.status === 'stopped' ? { status: message.status } : {}),
    ...(typeof message.error === 'string' ? { error: message.error } : {}),
    ...(message.errorKind === 'insufficient_tokens' ? { error_kind: message.errorKind } : {}),
  }
}

// PostgreSQL jsonb may return step objects with their properties in a different order.
function stepJson(steps: ConversationMessage['steps']): string {
  return JSON.stringify(steps ?? [], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  )
}

/** Date.parse keeps milliseconds while the server orders adjacent messages in microseconds. */
function timestampMicros(timestamp: string): number {
  const fraction = timestamp.match(/\.(\d+)/)?.[1] ?? ''
  return Date.parse(timestamp) * 1000 + Number(fraction.padEnd(6, '0').slice(3, 6))
}

/** The server stores linear browser history as a chain, including across request boundaries. */
function matchesLegacyMessages(saved: Conversation, messages: ConversationMessageInput[], count: number): boolean {
  if (saved.messages.length < count) return false
  let previous = -Infinity
  for (let index = 0; index < count; index++) {
    const message = messages[index]
    const stored = saved.messages[index]
    const actual = timestampMicros(stored.timestamp)
    // stamp_messages caps a time ahead of the server clock, which this browser cannot know, and
    // stamp_messages and plan_inserts advance a repeated or backward time to one microsecond after
    // its predecessor, including across batches. A stored time therefore follows its predecessor
    // and is no later than the sent time or that one-microsecond step.
    const sent = message.created_at ? timestampMicros(message.created_at) : actual
    const latest = Math.max(sent, previous + 1)
    if (
      stored.id !== message.id ||
      stored.role !== message.role ||
      stored.content !== message.content ||
      (stored.parent_id ?? null) !== (messages[index - 1]?.id ?? null) ||
      (stored.quoted_text ?? undefined) !== message.quoted_text ||
      (stored.rewrite_of ?? undefined) !== message.rewrite_of ||
      (stored.status ?? undefined) !== message.status ||
      (stored.error ?? undefined) !== message.error ||
      (stored.error_kind ?? undefined) !== message.error_kind ||
      !Number.isSafeInteger(actual) ||
      actual <= previous ||
      actual > latest ||
      stepJson(stored.steps) !== stepJson(message.steps)
    )
      return false
    previous = actual
  }
  return true
}

/** A single atomic upload without a durable reservation requires a complete matching conversation. */
async function alreadyImported(noteId: string, title: string, messages: ConversationMessageInput[]): Promise<boolean> {
  const list = await apiService.listConversations({ noteId })
  for (const entry of list) {
    if (entry.note_id !== noteId || entry.title !== title || entry.message_count < messages.length) continue
    const saved = await apiService.getConversation(entry.id)
    if (
      saved.id === entry.id &&
      saved.note_id === noteId &&
      saved.title === title &&
      matchesLegacyMessages(saved, messages, messages.length)
    )
      return true
  }
  return false
}

function unconfirmedImport(): ApiError {
  return new ApiError('Could not confirm the saved conversation.', 409, 'Conflict')
}

async function uploadLegacy(
  session: LegacySession,
  noteId: string,
  title: string,
  messages: ConversationMessageInput[],
): Promise<string | undefined> {
  if (new Set(messages.map((message) => message.id)).size !== messages.length) throw unconfirmedImport()
  const atomic = messages.length <= MAX_MESSAGES_PER_REQUEST
  // Reserve a target before creating the first batch. Even a lost create response
  // can then be recovered without adopting an unrelated conversation with the same first turn.
  const key = 'swl_chat_import:' + JSON.stringify([session.id, session.noteId, messages[0].id, messages.at(-1)?.id])
  const reserved = localStorage.getItem(key)
  const id = reserved ?? randomUuid()
  let reservation: string | undefined = key
  if (!reserved) {
    try {
      localStorage.setItem(key, id)
      if (localStorage.getItem(key) !== id) throw new Error('Could not persist the conversation import id.')
    } catch (error) {
      // A single request commits all messages or none. Only a durable id can
      // authorize resuming a partial history across multiple requests.
      if (!atomic) throw error
      captureError(error, 'chat-legacy-reservation')
      reservation = undefined
      if (await alreadyImported(noteId, title, messages)) return
    }
  }
  let saved: Conversation | undefined
  if (reserved) {
    try {
      saved = await apiService.getConversation(id)
    } catch (error) {
      if (!(error instanceof ApiError && error.statusCode === 404)) throw error
    }
  }
  if (!saved) {
    // The first batch already competes for a history slot. Use the entire
    // timeline's normalized UTC timestamps, even when the local summary is stale.
    let latest: string | undefined
    for (const { created_at } of messages) {
      if (created_at && (!latest || created_at > latest)) latest = created_at
    }
    try {
      saved = await apiService.createConversation({
        import_id: id,
        import_last_message_at: latest,
        title,
        note_id: noteId,
        messages: messages.slice(0, MAX_MESSAGES_PER_REQUEST),
      })
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.statusCode === 409 &&
        atomic &&
        (await alreadyImported(noteId, title, messages))
      ) {
        return reservation
      }
      throw error
    }
  }
  function confirmedCount(detail: Conversation, expected: number): number {
    const count = Math.min(detail.messages.length, messages.length)
    if (
      detail.id !== id ||
      detail.note_id !== noteId ||
      detail.title !== title ||
      count < expected ||
      (count !== messages.length && count % MAX_MESSAGES_PER_REQUEST !== 0) ||
      !matchesLegacyMessages(detail, messages, count)
    )
      throw unconfirmedImport()
    return count
  }

  let count = confirmedCount(saved, Math.min(MAX_MESSAGES_PER_REQUEST, messages.length))
  while (count < messages.length) {
    const batch = messages.slice(count, count + MAX_MESSAGES_PER_REQUEST)
    await apiService.appendConversationMessages(id, { messages: batch })
    // Append returns only a summary. A repeated id can have been skipped, so a
    // successful response or message count alone cannot confirm this batch.
    count = confirmedCount(await apiService.getConversation(id), count + batch.length)
  }
  return reservation
}

/** Removes one uploaded or skipped entry while preserving entries another tab stored meanwhile. */
function dropLegacySession(session: LegacySession, reservation?: string): void {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY)
    if (raw === null) return
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return
    const fingerprint = JSON.stringify(session)
    const index = parsed.findIndex((entry) => JSON.stringify(entry) === fingerprint)
    if (index < 0) return
    parsed.splice(index, 1)
    if (parsed.length === 0) localStorage.removeItem(LEGACY_STORAGE_KEY)
    else localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(parsed))
    if (reservation) localStorage.removeItem(reservation)
  } catch (error) {
    captureError(error, 'chat-legacy-import')
  }
}

async function importLegacyOnce(): Promise<number> {
  const raw = localStorage.getItem(LEGACY_STORAGE_KEY)
  if (!raw) return 0
  let sessions: LegacySession[]
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return 1
    sessions = parsed as LegacySession[]
  } catch (error) {
    captureError(error, 'chat-legacy-import')
    return 1
  }
  if (sessions.length === 0) {
    localStorage.removeItem(LEGACY_STORAGE_KEY)
    return 0
  }

  let firstFailure: unknown = null
  let ids: LegacyNoteIds = {}
  try {
    if (
      sessions.some(
        (entry) =>
          typeof entry?.noteId === 'string' &&
          COMPOSITE_NOTE_ID.test(entry.noteId) &&
          !hasLegacyNoteConflict(entry.noteId),
      )
    ) {
      ids = await loadLegacyNoteIds()
    }
  } catch (error) {
    captureError(error, 'chat-legacy-import')
    firstFailure = error
  }

  let rejected = 0
  const oldestFirst = [...sessions].sort((a, b) => Number(a?.updatedAt ?? 0) - Number(b?.updatedAt ?? 0))
  for (const session of oldestFirst) {
    if (!Array.isArray(session?.messages)) {
      rejected += 1
      continue
    }
    const rawMessages = (session.messages as LegacyMessage[]).filter((message) => message?.id !== WELCOME_MESSAGE_ID)
    if (rawMessages.length === 0) {
      dropLegacySession(session)
      continue
    }
    const messages = rawMessages
      .map(legacyMessageInput)
      .filter((message): message is ConversationMessageInput => message !== null)
    if (messages.length !== rawMessages.length || typeof session.noteId !== 'string' || !session.noteId.trim()) {
      rejected += 1
      continue
    }
    try {
      const noteId = resolveLegacyNoteId(session.noteId, ids)
      if (!noteId) {
        rejected += 1
        continue
      }
      const title = (typeof session.title === 'string' && session.title.trim() ? session.title.trim() : 'New Chat')
        .slice(0, 256)
        .trim()
      const reservation = await uploadLegacy(session, noteId, title, messages)
      dropLegacySession(session, reservation)
    } catch (error) {
      captureError(error, 'chat-legacy-import')
      if (error instanceof ApiError && (error.statusCode === 409 || error.statusCode === 422)) {
        rejected += 1
      } else {
        firstFailure ??= error
      }
    }
  }
  if (firstFailure !== null) throw firstFailure
  return rejected
}

const LEGACY_IMPORT_LOCK = 'skiplec-chat-legacy-import'

/** Serializes imports across tabs when the browser provides Web Locks; conflicts stay in the browser. */
function withLegacyImportLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks?.request) return run()
  return locks.request(LEGACY_IMPORT_LOCK, run) as Promise<T>
}

let legacyImport: Promise<number> | null = null

/**
 * Moves the sessions stored in the browser (`swl_chat_sessions`) into the account, removing each entry
 * after a successful create or complete readback. Unconfirmed uploads stay in the browser.
 * Resolves with the number of sessions the server rejected or reported as conflicting.
 */
export function importLegacySessions(): Promise<number> {
  legacyImport ??= withLegacyImportLock(importLegacyOnce).catch((error) => {
    legacyImport = null
    throw error
  })
  return legacyImport
}
