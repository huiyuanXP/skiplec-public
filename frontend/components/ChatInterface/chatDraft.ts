import { useCallback, useSyncExternalStore } from 'react'
import {
  COMPOSITE_NOTE_ID,
  hasLegacyNoteConflict,
  loadLegacyNoteIds,
  resolveLegacyNoteId,
  type LegacyNoteIds,
} from '../../services/legacyNoteId'
import { captureError } from '../../lib/errors'
import type { QuotedContext } from '../QuotedContextPopup'
import type { ChatAttachment } from '../../services/api'

const DRAFT_NAMESPACE = 'swl_chat_draft'
const QUOTE_NAMESPACE = 'swl_chat_quote'
const EDIT_NAMESPACE = 'swl_chat_edit'
const UNSENT_NAMESPACE = 'swl_chat_unsent'
const ATTACHMENTS_NAMESPACE = 'swl_chat_attachments'
const LAST_SLOT_KEY = 'swl_chat_last_slot'
const KEY_PREFIX = `${DRAFT_NAMESPACE}:`
const LEGACY_PREFIXES = [KEY_PREFIX, 'swl_chat_draft_v2:']

// Plain task ids already have unique keys. File-shaped ids require a fresh
// namespace because an earlier paper draft could have the same literal key.
function classKey(namespace: string, id: string): string {
  return (COMPOSITE_NOTE_ID.test(id) || id.includes('/') ? `${namespace}_v3:` : `${namespace}:`) + id
}

function draftKey(id: string): string {
  return classKey(DRAFT_NAMESPACE, id)
}

/** The storage slot for a conversation, or the new-chat slot of a note. */
export function chatSlot(conversationId: string | null | undefined, noteId: string | null | undefined): string {
  if (conversationId) return `conversation/${conversationId}`
  return noteId ? `new/${noteId}` : 'new/'
}

export type ChatSurface = 'note' | 'paper'

/** The slot for what the reader types before the page knows which document it opens. */
export function openingSlot(surface: ChatSurface): string {
  return `opening/${surface}`
}

/** The slot a submission's unsent question belongs to before it is accepted. */
export function unsentSlotFor(submission: {
  noteId: string | null
  conversationId: string
  request: { create?: unknown }
}): string {
  return submission.request.create
    ? chatSlot(null, submission.noteId)
    : chatSlot(submission.conversationId, null)
}

function conversationIdOfSlot(slot: string): string | null {
  return slot.startsWith('conversation/') ? slot.slice('conversation/'.length) : null
}

export interface EditDraft {
  conversationId: string
  messageId: string
  text: string
  quote: QuotedContext | null
  attachments: ChatAttachment[]
}

/** The model, source and thinking effort a question was submitted with. */
export interface UnsentSource {
  model: string
  provider: string
  thinking: string
}

export interface UnsentQuestion {
  turnId: string
  questionId: string
  conversationId: string
  text: string
  quote: QuotedContext | null
  attachments: ChatAttachment[]
  /** Set when the question edits an earlier one. */
  editOf?: string
  /** The model selection the question was submitted with; absent on older entries. */
  source?: UnsentSource
  savedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isQuote(value: unknown): value is QuotedContext {
  return isRecord(value) && typeof value.html === 'string' && typeof value.text === 'string'
}

function isAttachment(value: unknown): value is ChatAttachment {
  if (!isRecord(value)) return false
  const kind = value.kind
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.mime_type === 'string' &&
    (kind === 'image' || kind === 'text' || kind === 'pdf') &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size)
  )
}

function isAttachments(value: unknown): value is ChatAttachment[] {
  return Array.isArray(value) && value.every(isAttachment)
}

function isEditDraft(value: unknown): value is EditDraft {
  if (!isRecord(value)) return false
  return (
    typeof value.conversationId === 'string' &&
    typeof value.messageId === 'string' &&
    typeof value.text === 'string' &&
    (value.quote === null || isQuote(value.quote)) &&
    isAttachments(value.attachments)
  )
}

function isUnsentSource(value: unknown): value is UnsentSource {
  return (
    isRecord(value) &&
    typeof value.model === 'string' &&
    typeof value.provider === 'string' &&
    typeof value.thinking === 'string'
  )
}

function isUnsentQuestion(value: unknown): value is UnsentQuestion {
  if (!isRecord(value)) return false
  return (
    typeof value.turnId === 'string' &&
    typeof value.questionId === 'string' &&
    typeof value.conversationId === 'string' &&
    typeof value.text === 'string' &&
    (value.quote === null || isQuote(value.quote)) &&
    isAttachments(value.attachments) &&
    (value.editOf === undefined || typeof value.editOf === 'string') &&
    (value.source === undefined || isUnsentSource(value.source)) &&
    typeof value.savedAt === 'number' &&
    Number.isFinite(value.savedAt)
  )
}

function decodeQuote(raw: string): QuotedContext {
  const parsed: unknown = JSON.parse(raw)
  if (!isQuote(parsed)) throw new Error('Stored chat quote has an unexpected shape')
  return parsed
}

function decodeEditDraft(raw: string): EditDraft {
  const parsed: unknown = JSON.parse(raw)
  if (!isEditDraft(parsed)) throw new Error('Stored chat edit draft has an unexpected shape')
  return parsed
}

function decodeUnsent(raw: string): UnsentQuestion[] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed) || !parsed.every(isUnsentQuestion)) {
    throw new Error('Stored chat questions have an unexpected shape')
  }
  return [...parsed].sort((left, right) => left.savedAt - right.savedAt)
}

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return null
  }
}

function writeStored(key: string, value: string | null, context: string): boolean {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    return true
  } catch (error) {
    captureError(error, context)
    return false
  }
}

function decodeAttachments(raw: string): ChatAttachment[] {
  const parsed: unknown = JSON.parse(raw)
  if (!isAttachments(parsed)) throw new Error('Stored chat attachments have an unexpected shape')
  return parsed
}

/** Remembers the slot where the reader last left non-empty chat content for a note. */
export function rememberContentSlot(noteId: string | null | undefined, slot: string): void {
  if (!noteId) return
  try {
    const raw = localStorage.getItem(LAST_SLOT_KEY)
    let map: Record<string, string> = {}
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed) && Object.values(parsed).every((value) => typeof value === 'string')) {
        map = parsed as Record<string, string>
      }
    }
    if (map[noteId] === slot) return
    localStorage.setItem(LAST_SLOT_KEY, JSON.stringify({ ...map, [noteId]: slot }))
  } catch (error) {
    captureError(error, 'chat-draft-write')
  }
}

/** The slot the reader last wrote chat content in for a note. */
export function readLastContentSlot(noteId: string | null | undefined): string | null {
  if (!noteId) return null
  try {
    const raw = localStorage.getItem(LAST_SLOT_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || typeof parsed[noteId] !== 'string') return null
    return parsed[noteId]
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return null
  }
}

function remapRememberedSlot(previousSlot: string, nextSlot: string): void {
  try {
    const raw = localStorage.getItem(LAST_SLOT_KEY)
    if (raw === null) return
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return
    let changed = false
    const next: Record<string, string> = {}
    for (const [noteId, slot] of Object.entries(parsed)) {
      if (typeof slot !== 'string') continue
      if (slot === previousSlot) {
        next[noteId] = nextSlot
        changed = true
      } else {
        next[noteId] = slot
      }
    }
    if (changed) localStorage.setItem(LAST_SLOT_KEY, JSON.stringify(next))
  } catch (error) {
    captureError(error, 'chat-draft-move')
  }
}

/** The uploaded attachments of a plain draft slot. */
export function readDraftAttachments(slot: string | null | undefined): ChatAttachment[] {
  if (!slot) return []
  const raw = readStored(classKey(ATTACHMENTS_NAMESPACE, slot))
  if (raw === null) return []
  try {
    return decodeAttachments(raw)
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return []
  }
}

export function writeDraftAttachments(slot: string | null | undefined, attachments: ChatAttachment[]): boolean {
  if (!slot) return true
  return writeStored(
    classKey(ATTACHMENTS_NAMESPACE, slot),
    attachments.length === 0 ? null : JSON.stringify(attachments),
    'chat-draft-write',
  )
}

/** Clears the plain draft of a slot while leaving its edit draft and unsent questions. */
export function clearPlainDraft(slot: string | null | undefined): void {
  if (!slot) return
  writeStored(draftKey(slot), null, 'chat-draft-write')
  writeStored(classKey(QUOTE_NAMESPACE, slot), null, 'chat-draft-write')
  writeStored(classKey(ATTACHMENTS_NAMESPACE, slot), null, 'chat-draft-write')
}

/** True when a slot still holds something the reader could come back to. */
export function slotHasContent(slot: string | null | undefined): boolean {
  if (!slot) return false
  const text = readDraft(slot)
  if (text !== '') return true
  if (readQuote(slot) !== null) return true
  if (readDraftAttachments(slot).length > 0) return true
  if (readEditDraft(slot) !== null) return true
  return readUnsent(slot).length > 0
}

/**
 * Moves the note-keyed plain draft kept by earlier versions into a slot. An old explicit empty value
 * clears the old key; a slot that already holds a value keeps the old key for a later empty slot.
 */
export function migrateNoteDraftToSlot(
  noteId: string | null | undefined,
  slot: string,
): { moved: boolean; failed: boolean } {
  if (!noteId || !slot) return { moved: false, failed: false }
  const sourceKey = draftKey(noteId)
  const destinationKey = draftKey(slot)
  try {
    const raw = localStorage.getItem(sourceKey)
    if (raw === null) return { moved: false, failed: false }
    if (raw === '') {
      localStorage.removeItem(sourceKey)
      return { moved: false, failed: false }
    }
    if (localStorage.getItem(destinationKey) !== null) return { moved: false, failed: false }
    localStorage.setItem(destinationKey, raw)
    localStorage.removeItem(sourceKey)
    return { moved: true, failed: false }
  } catch (error) {
    captureError(error, 'chat-draft-move')
    return { moved: false, failed: true }
  }
}

/** The quote attached to a slot's chat input. */
export function readQuote(id: string | null | undefined): QuotedContext | null {
  if (!id) return null
  const raw = readStored(classKey(QUOTE_NAMESPACE, id))
  if (raw === null) return null
  try {
    return decodeQuote(raw)
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return null
  }
}

export function writeQuote(id: string | null | undefined, quote: QuotedContext | null): boolean {
  if (!id) return true
  return writeStored(classKey(QUOTE_NAMESPACE, id), quote === null ? null : JSON.stringify(quote), 'chat-draft-write')
}

/** The question the reader is editing from an earlier message. */
export function readEditDraft(id: string | null | undefined): EditDraft | null {
  if (!id) return null
  const raw = readStored(classKey(EDIT_NAMESPACE, id))
  if (raw === null) return null
  try {
    return decodeEditDraft(raw)
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return null
  }
}

export function writeEditDraft(id: string | null | undefined, edit: EditDraft | null): boolean {
  if (!id) return true
  return writeStored(classKey(EDIT_NAMESPACE, id), edit === null ? null : JSON.stringify(edit), 'chat-draft-write')
}

/** Questions the reader sent but the server has not accepted yet, oldest first. */
export function readUnsent(id: string | null | undefined): UnsentQuestion[] {
  if (!id) return []
  const raw = readStored(classKey(UNSENT_NAMESPACE, id))
  if (raw === null) return []
  try {
    return decodeUnsent(raw)
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return []
  }
}

export function saveUnsent(id: string | null | undefined, question: UnsentQuestion): boolean {
  if (!id) return true
  const existing = readUnsent(id)
  const previous = existing.find((candidate) => candidate.turnId === question.turnId)
  const kept = !question.source && previous?.source ? { ...question, source: previous.source } : question
  const questions = existing.filter((candidate) => candidate.turnId !== question.turnId)
  questions.push(kept)
  questions.sort((left, right) => left.savedAt - right.savedAt)
  const saved = writeStored(classKey(UNSENT_NAMESPACE, id), JSON.stringify(questions), 'chat-draft-write')
  if (saved) notifyUnsent()
  return saved
}

export function removeUnsent(id: string | null | undefined, turnId: string): void {
  if (!id) return
  const remaining = readUnsent(id).filter((candidate) => candidate.turnId !== turnId)
  const removed = writeStored(
    classKey(UNSENT_NAMESPACE, id),
    remaining.length === 0 ? null : JSON.stringify(remaining),
    'chat-draft-write',
  )
  if (removed) notifyUnsent()
}

const EMPTY_UNSENT: UnsentQuestion[] = []

interface UnsentSnapshot {
  raw: string | null
  questions: UnsentQuestion[]
}

const unsentSnapshots = new Map<string, UnsentSnapshot>()
const unsentListeners = new Set<() => void>()
let storageListening = false

function notifyUnsent(): void {
  for (const listener of [...unsentListeners]) listener()
}

function onStorageChange(): void {
  notifyUnsent()
}

function subscribeUnsent(listener: () => void): () => void {
  unsentListeners.add(listener)
  if (!storageListening && typeof window !== 'undefined') {
    window.addEventListener('storage', onStorageChange)
    storageListening = true
  }
  return () => {
    unsentListeners.delete(listener)
    if (unsentListeners.size === 0 && storageListening && typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorageChange)
      storageListening = false
    }
  }
}

function unsentSnapshot(key: string): UnsentQuestion[] {
  let raw: string | null
  try {
    raw = localStorage.getItem(key)
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return EMPTY_UNSENT
  }
  const cached = unsentSnapshots.get(key)
  if (cached && cached.raw === raw) return cached.questions

  let questions = EMPTY_UNSENT
  if (raw !== null) {
    try {
      const decoded = decodeUnsent(raw)
      if (decoded.length > 0) questions = decoded
    } catch (error) {
      captureError(error, 'chat-draft-read')
    }
  }
  unsentSnapshots.set(key, { raw, questions })
  return questions
}

/** The unsent questions of a note; local saves and storage events from other tabs refresh it. */
export function useUnsentQuestions(id: string | null | undefined): UnsentQuestion[] {
  const key = id ? classKey(UNSENT_NAMESPACE, id) : null
  const subscribe = useCallback((listener: () => void) => subscribeUnsent(listener), [])
  const getSnapshot = useCallback(() => (key ? unsentSnapshot(key) : EMPTY_UNSENT), [key])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

interface StoredDraftKey {
  id: string
  key: string
  stable: boolean
}

function storedDraftKeys(): StoredDraftKey[] {
  const entries: StoredDraftKey[] = []
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      const prefix = LEGACY_PREFIXES.find((candidate) => key?.startsWith(candidate))
      if (!key || !prefix) continue
      const id = key.slice(prefix.length)
      if (COMPOSITE_NOTE_ID.test(id) && !hasLegacyNoteConflict(id)) entries.push({ id, key, stable: prefix !== KEY_PREFIX })
    }
  } catch (error) {
    captureError(error, 'chat-draft-read')
  }
  return entries
}

/** The unsent text the reader left in a slot's chat input. */
export function readDraft(slot: string | null | undefined): string {
  if (!slot) return ''
  try {
    return localStorage.getItem(draftKey(slot)) ?? ''
  } catch (error) {
    captureError(error, 'chat-draft-read')
    return ''
  }
}

/** Remembers the chat input text for a slot; an explicit empty value keeps the reader's clear over an older draft. */
export function writeDraft(slot: string | null | undefined, text: string): boolean {
  if (!slot) return true
  try {
    localStorage.setItem(draftKey(slot), text)
    return true
  } catch (error) {
    captureError(error, 'chat-draft-write')
    return false
  }
}

function moveCopied(sourceKey: string, destinationKey: string): boolean {
  try {
    const value = localStorage.getItem(sourceKey)
    if (value === null) return true
    if (localStorage.getItem(destinationKey) !== null) return false
    localStorage.setItem(destinationKey, value)
    localStorage.removeItem(sourceKey)
    return true
  } catch (error) {
    captureError(error, 'chat-draft-move')
    return false
  }
}

// A new-chat entry saved before the first question was accepted has no conversation id yet;
// accepting that question gives its slot an id, so those entries move with it.
function belongsToMove(conversationId: string, previousId: string | null, nextId: string | null): boolean {
  if (previousId !== null) return conversationId === previousId
  return nextId !== null && conversationId === ''
}

function rewrittenConversationId(
  conversationId: string,
  previousId: string | null,
  nextId: string | null,
): string | null {
  if (!nextId || conversationId === nextId) return null
  if (previousId !== null ? conversationId === previousId : conversationId === '') return nextId
  return null
}

function moveEditDraft(
  sourceKey: string,
  destinationKey: string,
  previousId: string | null,
  nextId: string | null,
  remapIds?: ReadonlyMap<string, string>,
): boolean {
  try {
    const raw = localStorage.getItem(sourceKey)
    if (raw === null) return true
    const edit = decodeEditDraft(raw)
    if (localStorage.getItem(destinationKey) !== null) return false
    const mappedMessageId = remapIds?.get(edit.messageId) ?? edit.messageId
    const rewritten = rewrittenConversationId(edit.conversationId, previousId, nextId)
    const moved = {
      ...edit,
      ...(rewritten ? { conversationId: rewritten } : {}),
      ...(mappedMessageId === edit.messageId ? {} : { messageId: mappedMessageId }),
    }
    localStorage.setItem(destinationKey, JSON.stringify(moved))
    localStorage.removeItem(sourceKey)
    return true
  } catch (error) {
    captureError(error, 'chat-draft-move')
    return false
  }
}

function moveUnsentQuestions(
  sourceKey: string,
  destinationKey: string,
  previousId: string | null,
  nextId: string | null,
  remapIds?: ReadonlyMap<string, string>,
): boolean {
  try {
    const raw = localStorage.getItem(sourceKey)
    if (raw === null) return true
    const questions = decodeUnsent(raw)
    const matches = (question: UnsentQuestion) =>
      (nextId !== null && question.conversationId === nextId) ||
      belongsToMove(question.conversationId, previousId, nextId)
    const moving = questions.filter(matches)
    if (moving.length === 0) return true
    if (localStorage.getItem(destinationKey) !== null) return false
    const moved = moving.map((question) => {
      const rewritten = rewrittenConversationId(question.conversationId, previousId, nextId)
      const nextQuestion = rewritten ? { ...question, conversationId: rewritten } : question
      if (!nextQuestion.editOf || !remapIds) return nextQuestion
      const mappedEditOf = remapIds.get(nextQuestion.editOf) ?? nextQuestion.editOf
      return mappedEditOf === nextQuestion.editOf ? nextQuestion : { ...nextQuestion, editOf: mappedEditOf }
    })
    localStorage.setItem(destinationKey, JSON.stringify(moved))
    const remaining = questions.filter((question) => !matches(question))
    if (remaining.length === 0) localStorage.removeItem(sourceKey)
    else localStorage.setItem(sourceKey, JSON.stringify(remaining))
    return true
  } catch (error) {
    captureError(error, 'chat-draft-move')
    return false
  }
}

function moveAttachments(sourceKey: string, destinationKey: string): boolean {
  try {
    const raw = localStorage.getItem(sourceKey)
    if (raw === null) return true
    const attachments = decodeAttachments(raw)
    if (localStorage.getItem(destinationKey) !== null) return false
    localStorage.setItem(destinationKey, JSON.stringify(attachments))
    localStorage.removeItem(sourceKey)
    return true
  } catch (error) {
    captureError(error, 'chat-draft-move')
    return false
  }
}

/**
 * The same conversation now lives at another slot (first question accepted or a 404 rebuild).
 * Plain text, quote, plain attachments, edit draft and matching unsent questions move on their own;
 * a category whose destination already holds a value or whose write fails keeps its original.
 */
export function moveDetachedDraft(
  previousSlot: string,
  nextSlot: string,
  previousConversationId: string | null = conversationIdOfSlot(previousSlot),
  nextConversationId: string | null = conversationIdOfSlot(nextSlot),
  remapIds?: ReadonlyMap<string, string>,
): boolean {
  if (previousSlot === nextSlot) return true
  const moved = [
    moveCopied(draftKey(previousSlot), draftKey(nextSlot)),
    moveCopied(classKey(QUOTE_NAMESPACE, previousSlot), classKey(QUOTE_NAMESPACE, nextSlot)),
    moveAttachments(
      classKey(ATTACHMENTS_NAMESPACE, previousSlot),
      classKey(ATTACHMENTS_NAMESPACE, nextSlot),
    ),
    moveEditDraft(
      classKey(EDIT_NAMESPACE, previousSlot),
      classKey(EDIT_NAMESPACE, nextSlot),
      previousConversationId,
      nextConversationId,
      remapIds,
    ),
    moveUnsentQuestions(
      classKey(UNSENT_NAMESPACE, previousSlot),
      classKey(UNSENT_NAMESPACE, nextSlot),
      previousConversationId,
      nextConversationId,
      remapIds,
    ),
  ]
  remapRememberedSlot(previousSlot, nextSlot)
  notifyUnsent()
  return moved.every(Boolean)
}

/** True while the browser holds a draft under an old `<task_id>-<file_name>` key. */
export function hasLegacyDrafts(): boolean {
  return storedDraftKeys().length > 0
}

interface DraftMigration {
  moved: string[]
  failed: boolean
}

/**
 * Moves drafts stored under old `<task_id>-<file_name>` keys to the note's stable task id.
 * An old key moves only when the account confirms one owner, no draft exists
 * under the new key (including an explicit empty value clearing it), and the new value is written.
 * Keep failed originals for retry while reporting the drafts that did move.
 */
export function migrateLegacyDrafts(ids: LegacyNoteIds): DraftMigration {
  const result: DraftMigration = { moved: [], failed: false }
  const byTarget = new Map<string, StoredDraftKey[]>()
  for (const entry of storedDraftKeys()) {
    try {
      const target = resolveLegacyNoteId(entry.id, ids, entry.stable)
      if (!target) continue
      const group = byTarget.get(target) ?? []
      group.push(entry)
      byTarget.set(target, group)
    } catch (error) {
      captureError(error, 'chat-draft-move')
      result.failed = true
    }
  }

  for (const [target, entries] of byTarget) {
    if (entries.length !== 1) continue
    const entry = entries[0]
    try {
      const text = localStorage.getItem(entry.key)
      if (text === null) continue
      const targetKey = draftKey(target)
      if (localStorage.getItem(targetKey) !== null) continue
      localStorage.setItem(targetKey, text)
      result.moved.push(target)
      localStorage.removeItem(entry.key)
    } catch (error) {
      captureError(error, 'chat-draft-move')
      result.failed = true
    }
  }
  return result
}

let legacyDraftMigration: Promise<DraftMigration> | null = null

/**
 * Runs the draft move once per page load while an old key is present. Concurrent and later
 * callers share the result, so switching notes or mounting another chat panel does not rescan
 * the inventory. A failed load clears the attempt so a later mount can retry; stored drafts stay
 * unchanged until the move succeeds.
 */
export function migrateLegacyDraftsOnce(): Promise<DraftMigration> {
  if (legacyDraftMigration) return legacyDraftMigration
  if (!hasLegacyDrafts()) return Promise.resolve({ moved: [], failed: false })
  const promise = loadLegacyNoteIds()
    .then(migrateLegacyDrafts)
    .catch((error) => {
      legacyDraftMigration = null
      throw error
    })
  legacyDraftMigration = promise
  return promise
}

/** Clears the once-per-page draft migration attempt between tests. */
export function resetLegacyDraftMigration(): void {
  legacyDraftMigration = null
}
