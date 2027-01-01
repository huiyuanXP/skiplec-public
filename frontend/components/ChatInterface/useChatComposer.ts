import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChatAttachment } from '../../services/api'
import { apiService } from '../../services/api'
import { MAX_CHAT_ATTACHMENTS } from '../../services/api/chatLimits'
import { captureError } from '../../lib/errors'
import { randomUuid } from '@/lib/uuid'
import type { ChatMessage } from '../../types'
import type { QuotedContext } from '../QuotedContextPopup'
import {
  clearPlainDraft,
  hasLegacyDrafts,
  migrateLegacyDraftsOnce,
  migrateNoteDraftToSlot,
  moveDetachedDraft,
  readDraft,
  readDraftAttachments,
  readEditDraft,
  readQuote,
  rememberContentSlot,
  removeUnsent,
  saveUnsent,
  writeDraft,
  writeDraftAttachments,
  writeEditDraft,
  writeQuote,
  type EditDraft,
  type UnsentQuestion,
  type UnsentSource,
} from './chatDraft'
import { filterExistingAttachments } from './useUnsentInbox'

export type AttachmentError = 'count' | 'size' | 'missing' | { name: string; cause: unknown }

export interface PendingAttachment {
  localId: string
  name: string
  status: 'uploading' | 'ready'
  attachment?: ChatAttachment
  /** Belongs to a stored question, so removing it here keeps the server file. */
  borrowed?: boolean
}

export interface ComposerEditing {
  conversationId: string
  messageId: string
}

export interface ChatComposerOptions {
  /** The storage slot of the composer (a conversation or a note's new chat). */
  slot: string
  /** The bound note used to remember where the reader last wrote content. */
  noteId: string | null | undefined
  /** The page's slot for input typed before its document is known; its content moves into the document's new-chat slot. */
  openingSlot?: string | null
  /** The active chat session object; a new identity means a different conversation. */
  chat: object
  /** True while the chat history is loading; typing during it is carried into an opened session. */
  loading: boolean
  draftMoveFailed?: boolean
  /** The model selection a draft saved from this composer will be submitted with. */
  source?: UnsentSource
  /** Restores the model selection a question was submitted with when the question comes back to the input. */
  onRestoreSource?: (source: UnsentSource) => void
}

export interface ChatComposer {
  text: string
  quote: QuotedContext | null
  attachments: PendingAttachment[]
  readyAttachments: ChatAttachment[]
  uploading: boolean
  empty: boolean
  /** Reads the live refs so a caller in the same event can see a consume that has not painted yet. */
  isEmpty(): boolean
  attachmentError: AttachmentError | null
  editing: ComposerEditing | null
  draftRestoreFailed: boolean
  draftSaveFailed: boolean
  setText(value: string): void
  setQuote(quote: QuotedContext | null): void
  addFiles(files: File[]): void
  removeAttachment(localId: string): void
  setAttachmentError(error: AttachmentError | null): void
  beginEdit(question: ChatMessage, conversationId: string): boolean
  resumeEdit(edit: EditDraft): boolean
  cancelEdit(): void
  consume(what: 'all' | 'text-and-attachments'): void
  load(question: UnsentQuestion, options: { edit: boolean }): boolean
  remap(ids: ReadonlyMap<string, string>, conversationId?: string, slot?: string): void
}

interface PlainComposerState {
  text: string
  quote: QuotedContext | null
  attachments: PendingAttachment[]
}

interface EditBaseline {
  text: string
  quote: QuotedContext | null
  attachments: string
}

function readyAttachmentsOf(attachments: PendingAttachment[]): ChatAttachment[] {
  return attachments.flatMap((item) => (item.attachment ? [item.attachment] : []))
}

function attachmentsSignature(attachments: PendingAttachment[]): string {
  return attachments.map((item) => item.attachment?.id ?? `uploading:${item.localId}`).join('\u0000')
}

function sourceSignature(attachments: ChatAttachment[]): string {
  return attachments.map((item) => item.id).join('\u0000')
}

function sameQuote(left: QuotedContext | null, right: QuotedContext | null): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.text === right.text && left.html === right.html
}

function hasContent(text: string, quote: QuotedContext | null, attachments: ReadonlyArray<unknown>): boolean {
  return text.trim().length > 0 || quote !== null || attachments.length > 0
}

export function textToHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br />')
}

function quoteFromMessage(question: ChatMessage): QuotedContext | null {
  if (!question.quotedText) return null
  return { text: question.quotedText, html: textToHtml(question.quotedText) }
}

function chatIdOf(chat: object): string {
  const id = (chat as { id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

/**
 * Holds the chat composer state for one storage slot: the plain draft (text, quote, uploaded
 * attachments) in storage, uploads that finish after the reader leaves, and an edit session that
 * keeps the plain draft aside until it ends.
 */
export function useChatComposer(options: ChatComposerOptions): ChatComposer {
  const { slot, noteId, chat, loading, draftMoveFailed, openingSlot } = options

  const [text, setTextState] = useState('')
  const [quote, setQuoteState] = useState<QuotedContext | null>(null)
  const [attachments, setAttachmentsState] = useState<PendingAttachment[]>([])
  const [attachmentError, setAttachmentErrorState] = useState<AttachmentError | null>(null)
  const [editing, setEditingState] = useState<ComposerEditing | null>(null)
  const [draftRestoreFailed, setDraftRestoreFailed] = useState(false)
  const [draftSaveFailed, setDraftSaveFailed] = useState(false)

  const slotRef = useRef(slot)
  slotRef.current = slot
  const noteIdRef = useRef(noteId)
  noteIdRef.current = noteId
  const chatRef = useRef(chat)
  chatRef.current = chat
  const loadingRef = useRef(loading)
  loadingRef.current = loading
  const draftMoveFailedRef = useRef(draftMoveFailed)
  draftMoveFailedRef.current = draftMoveFailed
  const sourceRef = useRef(options.source)
  sourceRef.current = options.source
  const onRestoreSourceRef = useRef(options.onRestoreSource)
  onRestoreSourceRef.current = options.onRestoreSource

  const textRef = useRef('')
  const quoteRef = useRef<QuotedContext | null>(null)
  const pendingRef = useRef<PendingAttachment[]>([])
  const editingRef = useRef<ComposerEditing | null>(null)
  const plainRef = useRef<PlainComposerState | null>(null)
  const plainAttachmentMissingRef = useRef(false)
  const baselineRef = useRef<EditBaseline | null>(null)
  const previousSlotRef = useRef<string | null>(null)
  const previousDraftChatRef = useRef<object | null>(null)
  const editedDuringLoadRef = useRef(false)
  const draftTouchedRef = useRef(false)

  const mountedRef = useRef(true)
  const cancelledUploadsRef = useRef<Set<string>>(new Set())
  const uploadTargetsRef = useRef(new Map<string, { slot: string; edit: ComposerEditing | null }>())

  const replaceAttachments = useCallback((next: PendingAttachment[]) => {
    pendingRef.current = next
    setAttachmentsState(next)
  }, [])

  const deleteUploadedAttachment = useCallback((attachmentId: string) => {
    void apiService.deleteChatAttachment(attachmentId).catch((error) => {
      captureError(error, 'chat-attachment-delete')
    })
  }, [])

  const releaseAttachment = useCallback(
    (item: PendingAttachment) => {
      if (item.borrowed || !item.attachment) return
      deleteUploadedAttachment(item.attachment.id)
    },
    [deleteUploadedAttachment],
  )

  const writePlainText = useCallback((targetSlot: string, value: string, targetNoteId: string | null | undefined) => {
    const saved = writeDraft(targetSlot, value)
    if (saved && value !== '') rememberContentSlot(targetNoteId, targetSlot)
    return saved
  }, [])

  const writePlainQuote = useCallback(
    (targetSlot: string, nextQuote: QuotedContext | null, targetNoteId: string | null | undefined) => {
      const saved = writeQuote(targetSlot, nextQuote)
      if (saved && nextQuote !== null) rememberContentSlot(targetNoteId, targetSlot)
      return saved
    },
    [],
  )

  const writePlainAttachments = useCallback(
    (targetSlot: string, next: PendingAttachment[], targetNoteId: string | null | undefined) => {
      const ready = readyAttachmentsOf(next)
      const saved = writeDraftAttachments(targetSlot, ready)
      if (saved && ready.length > 0) rememberContentSlot(targetNoteId, targetSlot)
      return saved
    },
    [],
  )

  const writeEdit = useCallback(
    (
      targetSlot: string,
      state: ComposerEditing,
      nextText: string,
      nextQuote: QuotedContext | null,
      nextAttachments: PendingAttachment[],
      targetNoteId: string | null | undefined,
    ): boolean => {
      const saved = writeEditDraft(targetSlot, {
        conversationId: state.conversationId,
        messageId: state.messageId,
        text: nextText,
        quote: nextQuote,
        attachments: readyAttachmentsOf(nextAttachments),
      })
      if (saved) rememberContentSlot(targetNoteId, targetSlot)
      return saved
    },
    [],
  )

  const saveContentEntry = useCallback(
    (
      targetSlot: string,
      fields: {
        conversationId: string
        text: string
        quote: QuotedContext | null
        attachments: ChatAttachment[]
        editOf?: string
      },
    ): string | null => {
      const turnId = randomUuid()
      const saved = saveUnsent(targetSlot, {
        turnId,
        questionId: randomUuid(),
        conversationId: fields.conversationId,
        text: fields.text,
        quote: fields.quote,
        attachments: fields.attachments,
        ...(fields.editOf ? { editOf: fields.editOf } : {}),
        ...(sourceRef.current ? { source: sourceRef.current } : {}),
        savedAt: Date.now(),
      })
      if (!saved) return null
      rememberContentSlot(noteIdRef.current, targetSlot)
      return turnId
    },
    [],
  )

  const setText = useCallback(
    (value: string) => {
      draftTouchedRef.current = true
      if (loadingRef.current) editedDuringLoadRef.current = true
      textRef.current = value
      setTextState(value)
      const editingState = editingRef.current
      if (editingState) {
        setDraftSaveFailed(
          !writeEdit(slotRef.current, editingState, value, quoteRef.current, pendingRef.current, noteIdRef.current),
        )
        return
      }
      setDraftSaveFailed(!writePlainText(slotRef.current, value, noteIdRef.current))
    },
    [writeEdit, writePlainText],
  )

  const setQuote = useCallback(
    (next: QuotedContext | null) => {
      if (loadingRef.current) editedDuringLoadRef.current = true
      quoteRef.current = next
      setQuoteState(next)
      const editingState = editingRef.current
      if (editingState) {
        setDraftSaveFailed(
          !writeEdit(slotRef.current, editingState, textRef.current, next, pendingRef.current, noteIdRef.current),
        )
        return
      }
      setDraftSaveFailed(!writePlainQuote(slotRef.current, next, noteIdRef.current))
    },
    [writeEdit, writePlainQuote],
  )

  const appendAttachmentToOrigin = useCallback(
    (originSlot: string, originNoteId: string | null | undefined, originEdit: ComposerEditing | null, attachment: ChatAttachment) => {
      if (originEdit) {
        const draft = readEditDraft(originSlot)
        if (!draft || draft.conversationId !== originEdit.conversationId || draft.messageId !== originEdit.messageId) return
        const next = [...draft.attachments.filter((item) => item.id !== attachment.id), attachment]
        if (writeEditDraft(originSlot, { ...draft, attachments: next })) {
          rememberContentSlot(originNoteId, originSlot)
        }
        return
      }
      const current = readDraftAttachments(originSlot)
      const next = [...current.filter((item) => item.id !== attachment.id), attachment]
      if (writeDraftAttachments(originSlot, next)) {
        rememberContentSlot(originNoteId, originSlot)
      }
    },
    [],
  )

  const uploadAttachment = useCallback(
    async (file: File) => {
      if (pendingRef.current.length >= MAX_CHAT_ATTACHMENTS) return
      const localId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
      const originSlot = slotRef.current
      const originNoteId = noteIdRef.current
      const originEdit = editingRef.current ? { ...editingRef.current } : null
      uploadTargetsRef.current.set(localId, { slot: originSlot, edit: originEdit })
      replaceAttachments([...pendingRef.current, { localId, name: file.name, status: 'uploading' }])
      setAttachmentErrorState(null)
      try {
        const attachment = await apiService.uploadChatAttachment(file)
        const target = uploadTargetsRef.current.get(localId) ?? { slot: originSlot, edit: originEdit }
        uploadTargetsRef.current.delete(localId)
        if (cancelledUploadsRef.current.has(localId)) {
          deleteUploadedAttachment(attachment.id)
          return
        }
        const readyItem: PendingAttachment = {
          localId,
          name: attachment.name || file.name,
          status: 'ready',
          attachment,
        }
        if (mountedRef.current) {
          const live = pendingRef.current.find((entry) => entry.localId === localId)
          if (live) {
            const next = pendingRef.current.map((entry) => (entry.localId === localId ? readyItem : entry))
            replaceAttachments(next)
            const editingState = editingRef.current
            if (editingState) {
              setDraftSaveFailed(
                !writeEdit(slotRef.current, editingState, textRef.current, quoteRef.current, next, noteIdRef.current),
              )
            } else {
              setDraftSaveFailed(!writePlainAttachments(slotRef.current, next, noteIdRef.current))
            }
            return
          }
          const plain = plainRef.current
          if (plain?.attachments.some((entry) => entry.localId === localId)) {
            const nextPlainAttachments = plain.attachments.map((entry) =>
              entry.localId === localId ? readyItem : entry,
            )
            plainRef.current = { ...plain, attachments: nextPlainAttachments }
            setDraftSaveFailed(!writePlainAttachments(slotRef.current, nextPlainAttachments, noteIdRef.current))
            return
          }
          if (slotRef.current === target.slot) {
            const editingState = editingRef.current
            if (
              target.edit &&
              editingState &&
              editingState.conversationId === target.edit.conversationId &&
              editingState.messageId === target.edit.messageId
            ) {
              const next = [...pendingRef.current, readyItem]
              replaceAttachments(next)
              setDraftSaveFailed(
                !writeEdit(slotRef.current, editingState, textRef.current, quoteRef.current, next, noteIdRef.current),
              )
              return
            }
            if (!target.edit && !editingState) {
              const next = [...pendingRef.current, readyItem]
              replaceAttachments(next)
              setDraftSaveFailed(!writePlainAttachments(slotRef.current, next, noteIdRef.current))
              return
            }
            if (!target.edit && editingState && plainRef.current) {
              const nextPlain = [
                ...plainRef.current.attachments.filter(
                  (entry) => entry.localId !== localId && entry.attachment?.id !== attachment.id,
                ),
                readyItem,
              ]
              plainRef.current = { ...plainRef.current, attachments: nextPlain }
              setDraftSaveFailed(!writePlainAttachments(slotRef.current, nextPlain, noteIdRef.current))
              return
            }
          }
        }
        appendAttachmentToOrigin(target.slot, originNoteId, target.edit, attachment)
      } catch (error) {
        uploadTargetsRef.current.delete(localId)
        if (cancelledUploadsRef.current.has(localId) || !mountedRef.current) return
        captureError(error, 'chat-attachment-upload')
        const inPending = pendingRef.current.some((entry) => entry.localId === localId)
        if (inPending) {
          replaceAttachments(pendingRef.current.filter((entry) => entry.localId !== localId))
        }
        const plain = plainRef.current
        const inPlain = plain?.attachments.some((entry) => entry.localId === localId) ?? false
        if (inPlain && plain) {
          plainRef.current = {
            ...plain,
            attachments: plain.attachments.filter((entry) => entry.localId !== localId),
          }
        }
        if (inPending || inPlain) setAttachmentErrorState({ name: file.name, cause: error })
      }
    },
    [
      appendAttachmentToOrigin,
      deleteUploadedAttachment,
      replaceAttachments,
      writeEdit,
      writePlainAttachments,
    ],
  )

  const addFiles = useCallback(
    (files: File[]) => {
      if (loadingRef.current) editedDuringLoadRef.current = true
      const remaining = Math.max(0, MAX_CHAT_ATTACHMENTS - pendingRef.current.length)
      for (const file of files.slice(0, remaining)) void uploadAttachment(file)
      if (files.length > remaining) setAttachmentErrorState('count')
    },
    [uploadAttachment],
  )

  const removeAttachment = useCallback(
    (localId: string) => {
      if (loadingRef.current) editedDuringLoadRef.current = true
      cancelledUploadsRef.current.add(localId)
      const item = pendingRef.current.find((entry) => entry.localId === localId)
      const next = pendingRef.current.filter((entry) => entry.localId !== localId)
      replaceAttachments(next)
      setAttachmentErrorState(null)
      if (item) releaseAttachment(item)
      const editingState = editingRef.current
      if (editingState) {
        setDraftSaveFailed(
          !writeEdit(slotRef.current, editingState, textRef.current, quoteRef.current, next, noteIdRef.current),
        )
        return
      }
      setDraftSaveFailed(!writePlainAttachments(slotRef.current, next, noteIdRef.current))
    },
    [releaseAttachment, replaceAttachments, writeEdit, writePlainAttachments],
  )

  const clearPendingForSend = useCallback(() => {
    for (const item of pendingRef.current) {
      if (item.status === 'uploading') cancelledUploadsRef.current.add(item.localId)
    }
    replaceAttachments([])
    setAttachmentErrorState(null)
  }, [replaceAttachments])

  const restorePlain = useCallback(
    (releaseReady: boolean) => {
      const plain = plainRef.current
      const current = pendingRef.current
      for (const item of current) {
        if (item.status === 'uploading') cancelledUploadsRef.current.add(item.localId)
        else if (releaseReady) releaseAttachment(item)
      }
      plainRef.current = null
      editingRef.current = null
      baselineRef.current = null
      setEditingState(null)
      writeEditDraft(slotRef.current, null)
      const nextText = plain?.text ?? ''
      const nextQuote = plain?.quote ?? null
      textRef.current = nextText
      quoteRef.current = nextQuote
      setTextState(nextText)
      setQuoteState(nextQuote)
      replaceAttachments(plain?.attachments ?? [])
      setAttachmentErrorState(plainAttachmentMissingRef.current ? 'missing' : null)
      plainAttachmentMissingRef.current = false
    },
    [releaseAttachment, replaceAttachments],
  )

  const isEditModified = useCallback((): boolean => {
    const baseline = baselineRef.current
    if (!baseline) return true
    if (baseline.text !== textRef.current) return true
    if (!sameQuote(baseline.quote, quoteRef.current)) return true
    return baseline.attachments !== attachmentsSignature(pendingRef.current)
  }, [])

  const applyEditTarget = useCallback(
    (
      conversationId: string,
      messageId: string,
      content: string,
      nextQuote: QuotedContext | null,
      sourceAttachments: ChatAttachment[],
      baseline: EditBaseline | null,
      targetNoteId: string | null | undefined,
    ): boolean => {
      const editState: ComposerEditing = { conversationId, messageId }
      editingRef.current = editState
      setEditingState(editState)
      textRef.current = content
      quoteRef.current = nextQuote
      setTextState(content)
      setQuoteState(nextQuote)
      const mapped = sourceAttachments.map((attachment) => ({
        localId: attachment.id,
        name: attachment.name,
        status: 'ready' as const,
        attachment,
        borrowed: true,
      }))
      replaceAttachments(mapped)
      setAttachmentErrorState(null)
      baselineRef.current = baseline
      draftTouchedRef.current = true
      const saved = writeEdit(slotRef.current, editState, content, nextQuote, mapped, targetNoteId)
      setDraftSaveFailed(!saved)
      return saved
    },
    [replaceAttachments, writeEdit],
  )

  const beginEditContent = useCallback(
    (
      conversationId: string,
      messageId: string,
      content: string,
      nextQuote: QuotedContext | null,
      sourceAttachments: ChatAttachment[],
      baseline: 'initial' | null,
    ): boolean => {
      const current = editingRef.current
      if (!current) {
        plainRef.current = { text: textRef.current, quote: quoteRef.current, attachments: pendingRef.current }
        writePlainAttachments(slotRef.current, pendingRef.current, noteIdRef.current)
      } else {
        if (isEditModified()) {
          const saved = saveContentEntry(slotRef.current, {
            conversationId: current.conversationId,
            text: textRef.current,
            quote: quoteRef.current,
            attachments: readyAttachmentsOf(pendingRef.current),
            editOf: current.messageId,
          })
          if (!saved) {
            setDraftSaveFailed(true)
            return false
          }
        }
        for (const item of pendingRef.current) {
          if (item.status === 'uploading') cancelledUploadsRef.current.add(item.localId)
        }
      }
      return applyEditTarget(
        conversationId,
        messageId,
        content,
        nextQuote,
        sourceAttachments,
        baseline === 'initial'
          ? { text: content, quote: nextQuote, attachments: sourceSignature(sourceAttachments) }
          : null,
        noteIdRef.current,
      )
    },
    [applyEditTarget, isEditModified, saveContentEntry, writePlainAttachments],
  )

  const beginEdit = useCallback(
    (question: ChatMessage, conversationId: string): boolean =>
      beginEditContent(conversationId, question.id, question.content, quoteFromMessage(question), question.attachments ?? [], 'initial'),
    [beginEditContent],
  )

  const resumeEdit = useCallback(
    (edit: EditDraft): boolean =>
      beginEditContent(edit.conversationId, edit.messageId, edit.text, edit.quote, edit.attachments, null),
    [beginEditContent],
  )

  const cancelEdit = useCallback(() => {
    restorePlain(true)
  }, [restorePlain])

  const consume = useCallback(
    (what: 'all' | 'text-and-attachments') => {
      const editingState = editingRef.current
      if (editingState) {
        if (what === 'all') {
          // Sent attachments now belong to the stored question; the plain draft returns.
          restorePlain(false)
          return
        }
        clearPendingForSend()
        textRef.current = ''
        setTextState('')
        draftTouchedRef.current = true
        setDraftSaveFailed(
          !writeEdit(slotRef.current, editingState, '', quoteRef.current, pendingRef.current, noteIdRef.current),
        )
        return
      }
      clearPendingForSend()
      plainAttachmentMissingRef.current = false
      textRef.current = ''
      setTextState('')
      draftTouchedRef.current = true
      let saved = writeDraft(slotRef.current, '')
      saved = writeDraftAttachments(slotRef.current, []) && saved
      if (what === 'all') {
        quoteRef.current = null
        setQuoteState(null)
        saved = writeQuote(slotRef.current, null) && saved
      }
      setDraftSaveFailed(!saved)
    },
    [clearPendingForSend, restorePlain, writeEdit],
  )

  const load = useCallback(
    (question: UnsentQuestion, loadOptions: { edit: boolean }): boolean => {
      const targetSlot = slotRef.current
      const currentEditing = editingRef.current

      if (loadOptions.edit) {
        if (currentEditing) {
          const saved = saveContentEntry(targetSlot, {
            conversationId: currentEditing.conversationId,
            text: textRef.current,
            quote: quoteRef.current,
            attachments: readyAttachmentsOf(pendingRef.current),
            editOf: currentEditing.messageId,
          })
          if (!saved) {
            setDraftSaveFailed(true)
            return false
          }
          for (const item of pendingRef.current) {
            if (item.status === 'uploading') cancelledUploadsRef.current.add(item.localId)
          }
        } else {
          plainRef.current = { text: textRef.current, quote: quoteRef.current, attachments: pendingRef.current }
          writePlainAttachments(targetSlot, pendingRef.current, noteIdRef.current)
        }
        const loaded = applyEditTarget(
          question.conversationId,
          question.editOf ?? question.questionId,
          question.text,
          question.quote,
          question.attachments,
          null,
          noteIdRef.current,
        )
        if (question.source) onRestoreSourceRef.current?.(question.source)
        return loaded
      }

      let savedEditTurn: string | null = null
      if (currentEditing) {
        savedEditTurn = saveContentEntry(targetSlot, {
          conversationId: currentEditing.conversationId,
          text: textRef.current,
          quote: quoteRef.current,
          attachments: readyAttachmentsOf(pendingRef.current),
          editOf: currentEditing.messageId,
        })
        if (!savedEditTurn) {
          setDraftSaveFailed(true)
          return false
        }
      }
      const plainSource = currentEditing
        ? plainRef.current
        : { text: textRef.current, quote: quoteRef.current, attachments: pendingRef.current }
      if (plainSource && hasContent(plainSource.text, plainSource.quote, plainSource.attachments)) {
        const savedPlain = saveContentEntry(targetSlot, {
          conversationId: chatIdOf(chatRef.current),
          text: plainSource.text,
          quote: plainSource.quote,
          attachments: readyAttachmentsOf(plainSource.attachments),
        })
        if (!savedPlain) {
          if (savedEditTurn) removeUnsent(targetSlot, savedEditTurn)
          setDraftSaveFailed(true)
          return false
        }
      }

      for (const item of pendingRef.current) {
        if (item.status === 'uploading') cancelledUploadsRef.current.add(item.localId)
      }
      if (currentEditing) {
        for (const item of plainRef.current?.attachments ?? []) {
          if (item.status === 'uploading') cancelledUploadsRef.current.add(item.localId)
        }
      }

      plainRef.current = null
      plainAttachmentMissingRef.current = false
      editingRef.current = null
      baselineRef.current = null
      setEditingState(null)
      const mapped: PendingAttachment[] = question.attachments.map((attachment) => ({
        localId: attachment.id,
        name: attachment.name,
        status: 'ready',
        attachment,
      }))
      textRef.current = question.text
      quoteRef.current = question.quote
      setTextState(question.text)
      setQuoteState(question.quote)
      replaceAttachments(mapped)
      setAttachmentErrorState(null)
      if (question.source) onRestoreSourceRef.current?.(question.source)
      draftTouchedRef.current = true
      const editCleared = writeEditDraft(targetSlot, null)
      const textSaved = writePlainText(targetSlot, question.text, noteIdRef.current)
      const quoteSaved = writePlainQuote(targetSlot, question.quote, noteIdRef.current)
      const attachmentsSaved = writePlainAttachments(targetSlot, mapped, noteIdRef.current)
      const saved = editCleared && textSaved && quoteSaved && attachmentsSaved
      setDraftSaveFailed(!saved)
      return saved
    },
    [
      applyEditTarget,
      replaceAttachments,
      saveContentEntry,
      writePlainAttachments,
      writePlainQuote,
      writePlainText,
    ],
  )

  const remap = useCallback(
    (ids: ReadonlyMap<string, string>, conversationId?: string, nextSlot?: string) => {
      const current = editingRef.current
      if (!current) return
      const nextMessageId = ids.get(current.messageId) ?? current.messageId
      const nextConversationId = conversationId ?? current.conversationId
      const targetSlot = nextSlot !== undefined ? nextSlot : slotRef.current
      if (
        targetSlot === slotRef.current &&
        nextMessageId === current.messageId &&
        nextConversationId === current.conversationId
      )
        return
      const next: ComposerEditing = {
        ...current,
        conversationId: nextConversationId,
        messageId: nextMessageId,
      }
      for (const [localId, target] of uploadTargetsRef.current) {
        const targetSlotForUpload = target.slot === slotRef.current ? targetSlot : target.slot
        const targetEdit =
          target.edit &&
          target.edit.conversationId === current.conversationId &&
          target.edit.messageId === current.messageId
            ? { conversationId: nextConversationId, messageId: nextMessageId }
            : target.edit
        if (targetSlotForUpload !== target.slot || targetEdit !== target.edit) {
          uploadTargetsRef.current.set(localId, { slot: targetSlotForUpload, edit: targetEdit })
        }
      }
      editingRef.current = next
      setEditingState(next)
      const saved = writeEditDraft(targetSlot, {
        conversationId: nextConversationId,
        messageId: nextMessageId,
        text: textRef.current,
        quote: quoteRef.current,
        attachments: readyAttachmentsOf(pendingRef.current),
      })
      if (saved) rememberContentSlot(noteIdRef.current, targetSlot)
      setDraftSaveFailed(!saved)
    },
    [],
  )

  const pruneMissingAttachments = useCallback(
    (loadedSlot: string, storedAttachments: ChatAttachment[]) => {
      if (storedAttachments.length === 0) return
      void filterExistingAttachments(storedAttachments).then((existing) => {
        const existingIds = new Set(existing.map((item) => item.id))
        const missingIds = new Set(
          storedAttachments.filter((item) => !existingIds.has(item.id)).map((item) => item.id),
        )
        if (missingIds.size === 0) return
        const currentStored = readDraftAttachments(loadedSlot)
        const remainingStored = currentStored.filter((item) => !missingIds.has(item.id))
        if (remainingStored.length !== currentStored.length) writeDraftAttachments(loadedSlot, remainingStored)
        if (slotRef.current !== loadedSlot) return
        if (editingRef.current && plainRef.current) {
          plainRef.current = {
            ...plainRef.current,
            attachments: plainRef.current.attachments.filter(
              (item) => !(item.attachment && missingIds.has(item.attachment.id)),
            ),
          }
          plainAttachmentMissingRef.current = true
        } else if (!editingRef.current) {
          const filtered = pendingRef.current.filter(
            (item) => !(item.attachment && missingIds.has(item.attachment.id)),
          )
          if (filtered.length !== pendingRef.current.length) {
            replaceAttachments(filtered)
            plainAttachmentMissingRef.current = true
            setAttachmentErrorState('missing')
          }
        }
      })
    },
    [replaceAttachments],
  )

  // Moves typed content into the target slot, keeping whatever draft the target already held as an
  // unsent question. Returns true when the carried content was written, false when writing it
  // failed, and null when the existing draft could not be stored.
  const carryPlainContent = useCallback(
    (fromSlot: string, targetSlot: string, carried: PlainComposerState): boolean | null => {
      const conversationId = targetSlot.startsWith('conversation/')
        ? targetSlot.slice('conversation/'.length)
        : ''
      for (const [localId, target] of uploadTargetsRef.current) {
        if (target.slot === fromSlot) uploadTargetsRef.current.set(localId, { ...target, slot: targetSlot })
      }
      const existingText = readDraft(targetSlot)
      const existingQuote = readQuote(targetSlot)
      const existingAttachments = readDraftAttachments(targetSlot)
      if (existingText !== '' || existingQuote !== null || existingAttachments.length > 0) {
        const savedEntry = saveUnsent(targetSlot, {
          turnId: randomUuid(),
          questionId: randomUuid(),
          conversationId,
          text: existingText,
          quote: existingQuote,
          attachments: existingAttachments,
          ...(sourceRef.current ? { source: sourceRef.current } : {}),
          savedAt: Date.now(),
        })
        if (!savedEntry) {
          setDraftSaveFailed(true)
          return null
        }
        rememberContentSlot(noteIdRef.current, targetSlot)
      }
      const carriedAttachments = readyAttachmentsOf(carried.attachments)
      clearPlainDraft(targetSlot)
      const saved =
        writeDraft(targetSlot, carried.text) &&
        writeQuote(targetSlot, carried.quote) &&
        writeDraftAttachments(targetSlot, carriedAttachments)
      if (saved) {
        clearPlainDraft(fromSlot)
        if (carried.text !== '' || carried.quote !== null || carriedAttachments.length > 0) {
          rememberContentSlot(noteIdRef.current, targetSlot)
        }
      }
      return saved
    },
    [],
  )

  // Restore the destination before the browser paints an editable composer.
  useLayoutEffect(() => {
    const currentChat = chat
    const previousChat = previousDraftChatRef.current
    const previousSlot = previousSlotRef.current
    previousDraftChatRef.current = currentChat
    previousSlotRef.current = slot

    const sameChat = previousChat === currentChat
    if (sameChat && previousSlot !== null && previousSlot !== slot && slot.startsWith('conversation/')) {
      // The same conversation moved to a new slot (first question accepted or a 404 rebuild).
      const moved = moveDetachedDraft(previousSlot, slot)
      if (!moved || draftMoveFailedRef.current || (currentChat as { draftMoveFailed?: boolean }).draftMoveFailed) {
        setDraftSaveFailed(true)
      }
      for (const [localId, target] of uploadTargetsRef.current) {
        if (target.slot === previousSlot) uploadTargetsRef.current.set(localId, { ...target, slot })
      }
      plainAttachmentMissingRef.current = false
      if (!loading) editedDuringLoadRef.current = false
      return
    }
    if (sameChat && previousSlot === slot) {
      if (!loading) editedDuringLoadRef.current = false
      return
    }
    // A note switch commits twice: first the slot becomes the new note's slot while chat is still
    // the old object, then chat changes with loading true in the same slot. Keep the carry flag so
    // the opened conversation receives what was typed.
    if (previousSlot === slot && loading && editedDuringLoadRef.current) return

    // Input typed before the page knew its document sits in the opening slot and joins the
    // document's new-chat slot once that slot is known.
    if (openingSlot && slot !== openingSlot && slot.startsWith('new/')) {
      const fromOpening = previousSlot === openingSlot
      const carriedText = fromOpening ? textRef.current : readDraft(openingSlot)
      const carriedQuote = fromOpening ? quoteRef.current : readQuote(openingSlot)
      const carriedAttachments: PendingAttachment[] = fromOpening
        ? pendingRef.current
        : readDraftAttachments(openingSlot).map((attachment) => ({
            localId: attachment.id,
            name: attachment.name,
            status: 'ready' as const,
            attachment,
          }))
      if (hasContent(carriedText, carriedQuote, carriedAttachments)) {
        if (!fromOpening) {
          textRef.current = carriedText
          quoteRef.current = carriedQuote
          setTextState(carriedText)
          setQuoteState(carriedQuote)
          replaceAttachments(carriedAttachments)
        }
        const saved = carryPlainContent(openingSlot, slot, {
          text: carriedText,
          quote: carriedQuote,
          attachments: carriedAttachments,
        })
        if (saved === null) {
          editedDuringLoadRef.current = false
          return
        }
        plainRef.current = null
        plainAttachmentMissingRef.current = false
        editingRef.current = null
        baselineRef.current = null
        setEditingState(null)
        setAttachmentErrorState(null)
        setDraftSaveFailed(!saved)
        draftTouchedRef.current = true
        editedDuringLoadRef.current = Boolean(noteIdRef.current)
        return
      }
    }

    // Typing during the note's history load belongs to the session that opens automatically.
    if (
      previousChat !== null &&
      !sameChat &&
      previousSlot &&
      previousSlot.startsWith('new/') &&
      slot.startsWith('conversation/') &&
      editedDuringLoadRef.current
    ) {
      const carriedAttachments = readyAttachmentsOf(pendingRef.current)
      const saved = carryPlainContent(previousSlot, slot, {
        text: textRef.current,
        quote: quoteRef.current,
        attachments: pendingRef.current,
      })
      if (saved === null) {
        editedDuringLoadRef.current = false
        return
      }
      plainRef.current = null
      plainAttachmentMissingRef.current = false
      editingRef.current = null
      baselineRef.current = null
      setEditingState(null)
      setAttachmentErrorState(null)
      setDraftSaveFailed(!saved)
      editedDuringLoadRef.current = false
      if (carriedAttachments.length > 0) pruneMissingAttachments(slot, carriedAttachments)
      return
    }

    plainRef.current = null
    plainAttachmentMissingRef.current = false
    editingRef.current = null
    baselineRef.current = null
    setEditingState(null)
    draftTouchedRef.current = false
    editedDuringLoadRef.current = false
    setDraftRestoreFailed(false)
    setDraftSaveFailed(false)
    setAttachmentErrorState(null)
    const nextText = readDraft(slot)
    const nextQuote = readQuote(slot)
    const storedAttachments = readDraftAttachments(slot)
    textRef.current = nextText
    quoteRef.current = nextQuote
    setTextState(nextText)
    setQuoteState(nextQuote)
    const loaded: PendingAttachment[] = storedAttachments.map((attachment) => ({
      localId: attachment.id,
      name: attachment.name,
      status: 'ready',
      attachment,
    }))
    replaceAttachments(loaded)
    pruneMissingAttachments(slot, storedAttachments)
  }, [chat, loading, openingSlot, slot, carryPlainContent, pruneMissingAttachments, replaceAttachments])

  // One-time move of old composite drafts, then the note-keyed plain draft moves into the slot
  // once history has loaded. A slot that already holds a value keeps the old key for later.
  useEffect(() => {
    if (loading || !noteId) return
    let active = true
    void (async () => {
      let failed = false
      if (hasLegacyDrafts()) {
        try {
          const result = await migrateLegacyDraftsOnce()
          failed = result.failed
        } catch (error) {
          captureError(error, 'chat-draft-migration')
          failed = true
        }
        if (!active) return
      }
      // A note switch commits once before its history load sets loading, while the slot
      // still names the previous note's conversation. Let that render settle first.
      await Promise.resolve()
      if (!active || loadingRef.current) return
      const targetSlot = slotRef.current
      const migrated = migrateNoteDraftToSlot(noteId, targetSlot)
      if (!active) return
      setDraftRestoreFailed(failed || migrated.failed)
      if (!migrated.moved || draftTouchedRef.current) return
      const restored = readDraft(targetSlot)
      textRef.current = restored
      setTextState(restored)
    })()
    return () => {
      active = false
    }
  }, [noteId, slot, loading])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const readyAttachments = useMemo(() => readyAttachmentsOf(attachments), [attachments])
  const uploading = attachments.some((item) => item.status === 'uploading')
  const empty = editing === null && !text.trim() && quote === null && attachments.length === 0
  const isEmpty = useCallback(
    () =>
      editingRef.current === null &&
      !textRef.current.trim() &&
      quoteRef.current === null &&
      pendingRef.current.length === 0,
    [],
  )

  return {
    text,
    quote,
    attachments,
    readyAttachments,
    uploading,
    empty,
    isEmpty,
    attachmentError,
    editing,
    draftRestoreFailed,
    draftSaveFailed,
    setText,
    setQuote,
    addFiles,
    removeAttachment,
    setAttachmentError: setAttachmentErrorState,
    beginEdit,
    resumeEdit,
    cancelEdit,
    consume,
    load,
    remap,
  }
}
