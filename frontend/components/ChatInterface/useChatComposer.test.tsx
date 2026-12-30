import { StrictMode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAttachment } from '../../services/api'
import type { ChatMessage } from '../../types'
import {
  openingSlot,
  readDraft,
  readDraftAttachments,
  readEditDraft,
  readQuote,
  readUnsent,
  resetLegacyDraftMigration,
  writeDraft,
  writeDraftAttachments,
  writeQuote,
  type EditDraft,
  type UnsentQuestion,
} from './chatDraft'
import { useChatComposer, type ChatComposerOptions } from './useChatComposer'

const api = vi.hoisted(() => ({
  uploadChatAttachment: vi.fn(),
  deleteChatAttachment: vi.fn(),
  chatAttachmentExists: vi.fn(),
  listChatNoteIds: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('@sentry/react', () => ({
  withScope: vi.fn(),
  captureException: vi.fn(),
}))

const QUOTE_A = { text: 'Quote A', html: '<p>Quote A</p>' }
const QUOTE_B = { text: 'Quote B', html: '<p>Quote B</p>' }

function attachment(id: string, name = `${id}.png`): ChatAttachment {
  return { id, name, mime_type: 'image/png', kind: 'image', size: 12 }
}

function uploadFile(name: string): File {
  return new File(['x'], name, { type: 'image/png' })
}

function userQuestion(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'q1', role: 'user', content: 'original question', timestamp: new Date(0), ...overrides }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const SLOT = 'conversation/chat-1'

function setup(overrides: Partial<ChatComposerOptions> = {}) {
  const initial: ChatComposerOptions = {
    slot: SLOT,
    noteId: 'note-a',
    chat: { id: 'chat-1' },
    loading: false,
    ...overrides,
  }
  const rendered = renderHook((props: ChatComposerOptions) => useChatComposer(props), { initialProps: initial })
  return { ...rendered, initial }
}

describe('useChatComposer', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    resetLegacyDraftMigration()
    api.deleteChatAttachment.mockResolvedValue(undefined)
    api.chatAttachmentExists.mockResolvedValue(true)
    api.listChatNoteIds.mockResolvedValue({})
    api.uploadChatAttachment.mockImplementation((file: File) =>
      Promise.resolve(attachment(`srv-${file.name}`, file.name)),
    )
  })

  it('restores the plain draft and quote and writes every change immediately', () => {
    writeDraft(SLOT, 'saved text')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()

    expect(result.current.text).toBe('saved text')
    expect(result.current.quote).toEqual(QUOTE_A)

    act(() => result.current.setText('new text'))
    expect(readDraft(SLOT)).toBe('new text')

    act(() => result.current.setQuote(QUOTE_B))
    expect(readQuote(SLOT)).toEqual(QUOTE_B)

    act(() => result.current.setQuote(null))
    expect(readQuote(SLOT)).toBeNull()
  })

  it('keeps each slot own text and quote when switching conversations', () => {
    writeDraft('conversation/a', 'alpha')
    writeQuote('conversation/a', QUOTE_A)
    writeDraft('conversation/b', 'beta')
    writeQuote('conversation/b', QUOTE_B)
    const { result, rerender, initial } = setup({ slot: 'conversation/a', chat: { id: 'a' } })

    expect(result.current.quote).toEqual(QUOTE_A)
    rerender({ ...initial, slot: 'conversation/b', chat: { id: 'b' } })
    expect(result.current.text).toBe('beta')
    expect(result.current.quote).toEqual(QUOTE_B)

    act(() => result.current.setQuote(QUOTE_A))
    rerender({ ...initial, slot: 'conversation/a', chat: { id: 'a' } })
    expect(result.current.quote).toEqual(QUOTE_A)
    act(() => result.current.setQuote(QUOTE_B))
    rerender({ ...initial, slot: 'conversation/b', chat: { id: 'b' } })
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(readQuote('conversation/b')).toEqual(QUOTE_A)
    expect(readQuote('conversation/a')).toEqual(QUOTE_B)
  })

  it('reports a draft save failure when storage rejects a write', () => {
    const { result } = setup()
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    try {
      act(() => result.current.setText('too long'))
      expect(result.current.draftSaveFailed).toBe(true)
    } finally {
      spy.mockRestore()
    }
    act(() => result.current.setText('fits'))
    expect(result.current.draftSaveFailed).toBe(false)
  })

  it('keeps uploaded attachments in their slot when switching conversations', async () => {
    const { result, rerender, initial } = setup({ slot: 'conversation/a', chat: { id: 'a' } })
    await act(async () => {
      result.current.addFiles([uploadFile('one.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))

    rerender({ ...initial, slot: 'conversation/b', chat: { id: 'b' } })
    expect(result.current.attachments).toEqual([])
    expect(api.deleteChatAttachment).not.toHaveBeenCalled()
    expect(readDraftAttachments('conversation/a')).toEqual([attachment('srv-one.png', 'one.png')])

    rerender({ ...initial, slot: 'conversation/a', chat: { id: 'a' } })
    expect(result.current.readyAttachments).toEqual([attachment('srv-one.png', 'one.png')])
  })

  it('tracks uploads, caps the count, reports upload errors, and deletes removed files', async () => {
    const pending = deferred<ChatAttachment>()
    api.uploadChatAttachment.mockReturnValueOnce(pending.promise)
    const { result } = setup()

    act(() => result.current.addFiles([uploadFile('slow.png')]))
    expect(result.current.uploading).toBe(true)
    expect(result.current.attachments[0]).toMatchObject({ name: 'slow.png', status: 'uploading' })
    await act(async () => {
      pending.resolve(attachment('srv-1', 'slow.png'))
    })
    await waitFor(() => expect(result.current.readyAttachments).toEqual([attachment('srv-1', 'slow.png')]))

    act(() => result.current.removeAttachment(result.current.attachments[0].localId))
    expect(api.deleteChatAttachment).toHaveBeenCalledWith('srv-1')
    expect(result.current.attachments).toEqual([])

    api.uploadChatAttachment.mockRejectedValueOnce(new Error('nope'))
    act(() => result.current.addFiles([uploadFile('bad.png')]))
    await waitFor(() => expect(result.current.attachmentError).toMatchObject({ name: 'bad.png' }))
    expect(result.current.attachments).toEqual([])
  })

  it('reports a count error when files exceed the attachment limit', () => {
    api.uploadChatAttachment.mockReturnValue(new Promise(() => {}))
    const { result } = setup()
    const files = Array.from({ length: 11 }, (_, index) => uploadFile(`${index}.png`))
    act(() => result.current.addFiles(files))
    expect(result.current.attachments).toHaveLength(10)
    expect(result.current.attachmentError).toBe('count')
  })

  it('swaps in the edited question, keeps the plain draft stored, and writes edits to the edit draft', async () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('plain.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    const original = attachment('att-orig', 'orig.png')

    act(() =>
      result.current.beginEdit(
        userQuestion({ id: 'q1', content: 'original question', quotedText: 'hello <b>\nworld', attachments: [original] }),
        'chat-1',
      ),
    )

    expect(result.current.editing).toEqual({ conversationId: 'chat-1', messageId: 'q1' })
    expect(result.current.text).toBe('original question')
    expect(result.current.quote).toEqual({ text: 'hello <b>\nworld', html: 'hello &lt;b&gt;<br />world' })
    expect(result.current.attachments).toEqual([
      { localId: 'att-orig', name: 'orig.png', status: 'ready', attachment: original, borrowed: true },
    ])
    expect(readDraft(SLOT)).toBe('plain draft')
    expect(readQuote(SLOT)).toEqual(QUOTE_A)
    expect(readEditDraft(SLOT)).toEqual({
      conversationId: 'chat-1',
      messageId: 'q1',
      text: 'original question',
      quote: { text: 'hello <b>\nworld', html: 'hello &lt;b&gt;<br />world' },
      attachments: [original],
    })

    act(() => result.current.setText('edited question'))
    act(() => result.current.setQuote(QUOTE_B))
    expect(readDraft(SLOT)).toBe('plain draft')
    expect(readQuote(SLOT)).toEqual(QUOTE_A)
    expect(readEditDraft(SLOT)).toMatchObject({
      conversationId: 'chat-1',
      messageId: 'q1',
      text: 'edited question',
      quote: QUOTE_B,
    })
  })

  it('restores the plain draft, quote, and attachments when an edit is cancelled', async () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('plain.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    const original = attachment('att-orig', 'orig.png')

    act(() => result.current.beginEdit(userQuestion({ attachments: [original] }), 'chat-1'))
    await act(async () => {
      result.current.addFiles([uploadFile('edit.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(2))

    act(() => result.current.cancelEdit())

    expect(result.current.editing).toBeNull()
    expect(result.current.text).toBe('plain draft')
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(result.current.readyAttachments).toEqual([attachment('srv-plain.png', 'plain.png')])
    expect(readEditDraft(SLOT)).toBeNull()
    expect(api.deleteChatAttachment).toHaveBeenCalledWith('srv-edit.png')
    expect(api.deleteChatAttachment).not.toHaveBeenCalledWith('att-orig')
  })

  it('brings the plain draft back after sending an edit and keeps sent attachments', async () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('plain.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    const original = attachment('att-orig', 'orig.png')

    act(() => result.current.beginEdit(userQuestion({ attachments: [original] }), 'chat-1'))
    await act(async () => {
      result.current.addFiles([uploadFile('edit.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(2))

    act(() => result.current.consume('all'))

    expect(result.current.editing).toBeNull()
    expect(result.current.text).toBe('plain draft')
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(result.current.readyAttachments).toEqual([attachment('srv-plain.png', 'plain.png')])
    expect(readEditDraft(SLOT)).toBeNull()
    expect(readDraft(SLOT)).toBe('plain draft')
    expect(api.deleteChatAttachment).not.toHaveBeenCalled()
  })

  it('clears plain content on consume without deleting sent attachments', async () => {
    writeDraft(SLOT, 'draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('sent.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))

    act(() => result.current.consume('all'))

    expect(result.current.text).toBe('')
    expect(result.current.quote).toBeNull()
    expect(result.current.attachments).toEqual([])
    expect(readDraft(SLOT)).toBe('')
    expect(readQuote(SLOT)).toBeNull()
    expect(api.deleteChatAttachment).not.toHaveBeenCalled()

    act(() => result.current.setQuote(QUOTE_B))
    act(() => result.current.setText('rewrite text'))
    await act(async () => {
      result.current.addFiles([uploadFile('rewrite.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))

    act(() => result.current.consume('text-and-attachments'))

    expect(result.current.text).toBe('')
    expect(result.current.attachments).toEqual([])
    expect(result.current.quote).toEqual(QUOTE_B)
    expect(readQuote(SLOT)).toEqual(QUOTE_B)
    expect(api.deleteChatAttachment).not.toHaveBeenCalled()
  })

  it('saves a modified edit draft as unsent when switching to another question', () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()

    act(() => result.current.beginEdit(userQuestion({ id: 'q1', content: 'first' }), 'chat-1'))
    act(() => result.current.setText('first edited'))
    act(() => result.current.beginEdit(userQuestion({ id: 'q2', content: 'second' }), 'chat-1'))

    expect(result.current.text).toBe('second')
    expect(readEditDraft(SLOT)).toMatchObject({ messageId: 'q2', text: 'second' })
    expect(readUnsent(SLOT)).toHaveLength(1)
    expect(readUnsent(SLOT)[0]).toMatchObject({ text: 'first edited', editOf: 'q1' })

    act(() => result.current.cancelEdit())
    expect(result.current.text).toBe('plain draft')
    expect(result.current.quote).toEqual(QUOTE_A)
  })

  it('switches to another question without storing when the edit draft is unchanged', () => {
    writeDraft(SLOT, 'plain draft')
    const { result } = setup()

    act(() => result.current.beginEdit(userQuestion({ id: 'q1', content: 'first' }), 'chat-1'))
    act(() => result.current.beginEdit(userQuestion({ id: 'q2', content: 'second' }), 'chat-1'))

    expect(result.current.text).toBe('second')
    expect(readEditDraft(SLOT)).toMatchObject({ messageId: 'q2', text: 'second' })
    expect(readUnsent(SLOT)).toEqual([])
  })

  it('stores an edit draft and a separate plain draft before loading a plain question', async () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('plain.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    act(() => result.current.beginEdit(userQuestion({ id: 'q1', content: 'first' }), 'chat-1'))
    act(() => result.current.setText('edit draft'))
    act(() => result.current.setQuote(QUOTE_B))
    const incoming: UnsentQuestion = {
      turnId: 't-plain',
      questionId: 'q-plain',
      conversationId: 'chat-1',
      text: 'target text',
      quote: null,
      attachments: [],
      savedAt: 1,
    }

    act(() => result.current.load(incoming, { edit: false }))

    const saved = readUnsent(SLOT)
    expect(saved).toHaveLength(2)
    expect(saved.find((entry) => entry.editOf === 'q1')).toMatchObject({
      text: 'edit draft',
      quote: QUOTE_B,
      attachments: [],
    })
    expect(saved.find((entry) => !entry.editOf)).toMatchObject({
      text: 'plain draft',
      quote: QUOTE_A,
      attachments: [attachment('srv-plain.png', 'plain.png')],
    })
    expect(result.current.editing).toBeNull()
    expect(result.current.text).toBe('target text')
  })

  it('keeps the plain draft stored when loading an edit question', () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    const incoming: UnsentQuestion = {
      turnId: 't-edit',
      questionId: 'q-edit',
      conversationId: 'chat-1',
      text: 'target edit',
      quote: QUOTE_B,
      attachments: [],
      editOf: 'm-1',
      savedAt: 1,
    }

    act(() => result.current.load(incoming, { edit: true }))

    expect(result.current.editing).toEqual({ conversationId: 'chat-1', messageId: 'm-1' })
    expect(readDraft(SLOT)).toBe('plain draft')
    expect(readQuote(SLOT)).toEqual(QUOTE_A)
    expect(readEditDraft(SLOT)).toMatchObject({ text: 'target edit', messageId: 'm-1' })
  })

  it('keeps original attachment files on remove during an edit and deletes only edit uploads', async () => {
    const { result } = setup()
    const original = attachment('att-orig', 'orig.png')
    act(() => result.current.beginEdit(userQuestion({ attachments: [original] }), 'chat-1'))

    act(() => result.current.removeAttachment('att-orig'))
    expect(result.current.attachments).toEqual([])
    expect(api.deleteChatAttachment).not.toHaveBeenCalled()

    await act(async () => {
      result.current.addFiles([uploadFile('edit.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    act(() => result.current.removeAttachment(result.current.attachments[0].localId))
    expect(api.deleteChatAttachment).toHaveBeenCalledWith('srv-edit.png')
  })

  it('saves the current content as a new unsent question before loading another one', async () => {
    writeDraft(SLOT, 'current text')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('current.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    const targetAttachment = attachment('att-target', 'target.png')
    const incoming: UnsentQuestion = {
      turnId: 't-2',
      questionId: 'q-2',
      conversationId: 'chat-1',
      text: 'target text',
      quote: QUOTE_B,
      attachments: [targetAttachment],
      savedAt: 10,
    }

    act(() => result.current.load(incoming, { edit: false }))

    const saved = readUnsent(SLOT)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      conversationId: 'chat-1',
      text: 'current text',
      quote: QUOTE_A,
      attachments: [attachment('srv-current.png', 'current.png')],
    })
    expect(saved[0].turnId).not.toBe(incoming.turnId)
    expect(saved[0].questionId).not.toBe(incoming.questionId)
    expect(typeof saved[0].savedAt).toBe('number')
    expect(saved[0].editOf).toBeUndefined()
    expect(api.deleteChatAttachment).not.toHaveBeenCalled()

    expect(result.current.text).toBe('target text')
    expect(result.current.quote).toEqual(QUOTE_B)
    expect(result.current.editing).toBeNull()
    expect(result.current.attachments).toEqual([
      { localId: 'att-target', name: 'target.png', status: 'ready', attachment: targetAttachment },
    ])
    expect(readDraft(SLOT)).toBe('target text')
    expect(readQuote(SLOT)).toEqual(QUOTE_B)
  })

  it('enters the edit state on load and stores the edited message id', () => {
    const { result } = setup()
    act(() => result.current.beginEdit(userQuestion({ id: 'q1', content: 'first' }), 'chat-1'))
    act(() => result.current.setText('first edited'))
    const targetAttachment = attachment('att-target', 'target.png')
    const incoming: UnsentQuestion = {
      turnId: 't-3',
      questionId: 'q-3',
      conversationId: 'chat-1',
      text: 'target edit',
      quote: QUOTE_B,
      attachments: [targetAttachment],
      editOf: 'm-1',
      savedAt: 20,
    }

    act(() => result.current.load(incoming, { edit: true }))

    const saved = readUnsent(SLOT)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ text: 'first edited', editOf: 'q1' })
    expect(result.current.editing).toEqual({ conversationId: 'chat-1', messageId: 'm-1' })
    expect(result.current.text).toBe('target edit')
    expect(result.current.quote).toEqual(QUOTE_B)
    expect(result.current.attachments).toEqual([
      { localId: 'att-target', name: 'target.png', status: 'ready', attachment: targetAttachment, borrowed: true },
    ])
    expect(readEditDraft(SLOT)).toEqual({
      conversationId: 'chat-1',
      messageId: 'm-1',
      text: 'target edit',
      quote: QUOTE_B,
      attachments: [targetAttachment],
    })
    expect(readDraft(SLOT)).toBe('')
  })

  it('updates the message id of the active edit on remap', () => {
    const { result } = setup()
    act(() => result.current.beginEdit(userQuestion({ id: 'q1' }), 'chat-1'))

    act(() => result.current.remap(new Map([['q1', 'q9']])))

    expect(result.current.editing).toEqual({ conversationId: 'chat-1', messageId: 'q9' })
    expect(readEditDraft(SLOT)?.messageId).toBe('q9')
  })

  it('resumes a stored edit draft and keeps the plain draft for cancellation', () => {
    writeDraft(SLOT, 'plain draft')
    writeQuote(SLOT, QUOTE_A)
    const original = attachment('att-orig', 'orig.png')
    const edit: EditDraft = {
      conversationId: 'chat-1',
      messageId: 'q1',
      text: 'stored edit',
      quote: QUOTE_B,
      attachments: [original],
    }
    const { result } = setup()

    act(() => result.current.resumeEdit(edit))

    expect(result.current.editing).toEqual({ conversationId: 'chat-1', messageId: 'q1' })
    expect(result.current.text).toBe('stored edit')
    expect(result.current.quote).toEqual(QUOTE_B)
    expect(result.current.attachments).toEqual([
      { localId: 'att-orig', name: 'orig.png', status: 'ready', attachment: original, borrowed: true },
    ])
    expect(readDraft(SLOT)).toBe('plain draft')

    act(() => result.current.cancelEdit())
    expect(result.current.text).toBe('plain draft')
    expect(result.current.quote).toEqual(QUOTE_A)
  })

  it('keeps uploaded attachments in storage on unmount', async () => {
    const { result, unmount } = setup()
    await act(async () => {
      result.current.addFiles([uploadFile('plain.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    act(() =>
      result.current.beginEdit(userQuestion({ attachments: [attachment('att-orig', 'orig.png')] }), 'chat-1'),
    )
    await act(async () => {
      result.current.addFiles([uploadFile('edit.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(2))

    unmount()

    expect(api.deleteChatAttachment).not.toHaveBeenCalled()
    expect(readDraftAttachments(SLOT)).toEqual([attachment('srv-plain.png', 'plain.png')])
    expect(readEditDraft(SLOT)?.attachments).toEqual([
      attachment('att-orig', 'orig.png'),
      attachment('srv-edit.png', 'edit.png'),
    ])
  })

  it('keeps the current input when storing it before load fails', () => {
    writeDraft(SLOT, 'current input')
    writeQuote(SLOT, QUOTE_A)
    const { result } = setup()
    const incoming: UnsentQuestion = {
      turnId: 't-1',
      questionId: 'q-1',
      conversationId: 'chat-1',
      text: 'unsent question',
      quote: QUOTE_B,
      attachments: [],
      savedAt: 10,
    }
    const original = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith('swl_chat_unsent')) throw new Error('quota')
      original.call(this, key, value)
    })
    let loaded = true
    try {
      act(() => {
        loaded = result.current.load(incoming, { edit: false })
      })
    } finally {
      spy.mockRestore()
    }

    expect(loaded).toBe(false)
    expect(result.current.text).toBe('current input')
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(readDraft(SLOT)).toBe('current input')
    expect(readUnsent(SLOT)).toEqual([])
    expect(result.current.draftSaveFailed).toBe(true)
  })

  it('moves the composer content when the same conversation is rebuilt under a new key', () => {
    const chat = { id: 'old' }
    const { result, rerender, initial } = setup({
      slot: 'conversation/old',
      noteId: null,
      chat,
      draftMoveFailed: true,
    })
    act(() => result.current.setText('still typing'))
    act(() => result.current.setQuote(QUOTE_A))

    rerender({ ...initial, slot: 'conversation/new', chat, draftMoveFailed: true })

    expect(result.current.text).toBe('still typing')
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(result.current.draftSaveFailed).toBe(true)
    expect(readDraft('conversation/old')).toBe('')
    expect(readQuote('conversation/old')).toBeNull()

    act(() => result.current.setText('still typing more'))
    expect(readDraft('conversation/new')).toBe('still typing more')
  })

  it('migrates a legacy draft into the current draft id and reports restore failures', async () => {
    localStorage.setItem('swl_chat_draft:lecture-lecture.md', 'legacy text')
    api.listChatNoteIds.mockResolvedValueOnce({ 'lecture-lecture.md': 'note-a' })
    const { result } = setup()

    await waitFor(() => expect(result.current.text).toBe('legacy text'))
    expect(result.current.draftRestoreFailed).toBe(false)
    expect(readDraft(SLOT)).toBe('legacy text')
    expect(localStorage.getItem('swl_chat_draft:lecture-lecture.md')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft:note-a')).toBeNull()

    localStorage.setItem('swl_chat_draft:paper-lecture.md', 'legacy text')
    api.listChatNoteIds.mockRejectedValueOnce(new Error('offline'))
    resetLegacyDraftMigration()
    const failing = setup()
    await waitFor(() => expect(failing.result.current.draftRestoreFailed).toBe(true))
  })
  it('moves plain text, quote, attachments and matching unsent questions to the accepted slot', async () => {
    const chat = { id: null as string | null }
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat })
    await act(async () => {
      result.current.addFiles([uploadFile('one.png')])
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(1))
    act(() => result.current.setText('follow up'))
    act(() => result.current.setQuote(QUOTE_A))
    const matching: UnsentQuestion = {
      turnId: 't1',
      questionId: 'q1',
      conversationId: 'conv-new',
      text: 'first',
      quote: null,
      attachments: [],
      savedAt: 1,
    }
    const other: UnsentQuestion = { ...matching, turnId: 't2', questionId: 'q2', conversationId: 'conv-other' }
    localStorage.setItem(
      `swl_chat_unsent_v3:new/note-a`,
      JSON.stringify([matching, other]),
    )
    chat.id = 'conv-new'
    rerender({ ...initial, slot: 'conversation/conv-new' })

    expect(result.current.text).toBe('follow up')
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(result.current.readyAttachments).toEqual([attachment('srv-one.png', 'one.png')])
    expect(readDraft('conversation/conv-new')).toBe('follow up')
    expect(readQuote('conversation/conv-new')).toEqual(QUOTE_A)
    expect(readDraftAttachments('conversation/conv-new')).toEqual([attachment('srv-one.png', 'one.png')])
    expect(readUnsent('conversation/conv-new').map((entry) => entry.turnId)).toEqual(['t1'])
    expect(readUnsent('new/note-a').map((entry) => entry.turnId)).toEqual(['t2'])
  })

  it('adds a plain upload that finishes while editing its returned slot to the plain draft', async () => {
    const pending = deferred<ChatAttachment>()
    api.uploadChatAttachment.mockReturnValueOnce(pending.promise)
    const { result, rerender, initial } = setup({ slot: 'conversation/a', chat: { id: 'a' } })
    act(() => result.current.addFiles([uploadFile('slow.png')]))
    rerender({ ...initial, slot: 'conversation/b', chat: { id: 'b' } })
    rerender({ ...initial, slot: 'conversation/a', chat: { id: 'a' } })
    act(() => result.current.beginEdit(userQuestion(), 'a'))
    await act(async () => {
      pending.resolve(attachment('srv-slow', 'slow.png'))
    })

    expect(readDraftAttachments('conversation/a')).toEqual([attachment('srv-slow', 'slow.png')])
    act(() => result.current.cancelEdit())
    expect(result.current.readyAttachments).toEqual([attachment('srv-slow', 'slow.png')])
  })

  it('shows the missing attachment notice after cancelling an edit whose plain draft lost one', async () => {
    const missing = deferred<boolean>()
    api.chatAttachmentExists.mockReturnValueOnce(missing.promise)
    writeDraft('conversation/a', 'plain text')
    writeDraftAttachments('conversation/a', [attachment('gone', 'gone.png')])
    const { result } = setup({ slot: 'conversation/a', chat: { id: 'a' } })
    act(() => result.current.beginEdit(userQuestion(), 'a'))
    await act(async () => {
      missing.resolve(false)
    })
    act(() => result.current.cancelEdit())
    expect(result.current.attachments).toEqual([])
    expect(result.current.attachmentError).toBe('missing')
  })

  it('appends an upload to the slot it started in when the reader left that slot', async () => {
    const pending = deferred<ChatAttachment>()
    api.uploadChatAttachment.mockReturnValueOnce(pending.promise)
    const { result, rerender, initial } = setup({ slot: 'conversation/a', chat: { id: 'a' } })
    act(() => result.current.addFiles([uploadFile('slow.png')]))
    rerender({ ...initial, slot: 'conversation/b', chat: { id: 'b' } })
    await act(async () => {
      pending.resolve(attachment('srv-slow', 'slow.png'))
    })

    expect(api.deleteChatAttachment).not.toHaveBeenCalled()
    expect(readDraftAttachments('conversation/a')).toEqual([attachment('srv-slow', 'slow.png')])
    expect(readDraftAttachments('conversation/b')).toEqual([])
  })

  it('keeps an upload carried during history load with the opened conversation', async () => {
    const pending = deferred<ChatAttachment>()
    api.uploadChatAttachment.mockReturnValueOnce(pending.promise)
    const draftChat = { id: null as string | null }
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat: draftChat, loading: true })
    act(() => result.current.addFiles([uploadFile('slow.png')]))
    const sessionChat = { id: 'opened' }
    rerender({ ...initial, slot: 'conversation/opened', chat: sessionChat, loading: false })
    rerender({ ...initial, slot: 'conversation/other', chat: { id: 'other' }, loading: false })
    await act(async () => {
      pending.resolve(attachment('srv-slow', 'slow.png'))
    })

    expect(readDraftAttachments('conversation/opened')).toEqual([attachment('srv-slow', 'slow.png')])
    expect(readDraftAttachments('new/note-a')).toEqual([])
    expect(readDraftAttachments('conversation/other')).toEqual([])
  })

  it('drops a missing attachment carried during history load and shows the notice', async () => {
    api.chatAttachmentExists.mockResolvedValue(false)
    writeDraftAttachments('new/note-a', [attachment('gone', 'gone.png')])
    const draftChat = { id: null as string | null }
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat: draftChat, loading: true })
    expect(result.current.attachments).toHaveLength(1)
    act(() => result.current.setText('typed during load'))
    const sessionChat = { id: 'opened' }
    rerender({ ...initial, slot: 'conversation/opened', chat: sessionChat, loading: false })

    await waitFor(() => expect(result.current.attachments).toEqual([]))
    expect(result.current.text).toBe('typed during load')
    expect(result.current.attachmentError).toBe('missing')
    expect(readDraftAttachments('conversation/opened')).toEqual([])
  })

  it('carries a removal during history load into the opened conversation and stores its old draft', async () => {
    writeDraft('conversation/opened', 'old session draft')
    writeDraftAttachments('new/note-a', [attachment('srv-one', 'one.png')])
    const draftChat = { id: null as string | null }
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat: draftChat, loading: true })
    expect(result.current.attachments).toHaveLength(1)
    act(() => result.current.removeAttachment('srv-one'))

    const sessionChat = { id: 'opened' }
    rerender({ ...initial, slot: 'conversation/opened', chat: sessionChat, loading: false })

    expect(result.current.text).toBe('')
    expect(result.current.attachments).toEqual([])
    expect(readUnsent('conversation/opened')[0]).toMatchObject({
      conversationId: 'opened',
      text: 'old session draft',
    })
  })

  it('carries typing done during history load into the opened conversation and stores its old draft', async () => {
    writeDraft('conversation/opened', 'old session draft')
    const draftChat = { id: null as string | null }
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat: draftChat, loading: true })
    act(() => result.current.setText('typed during load'))

    const sessionChat = { id: 'opened' }
    rerender({ ...initial, slot: 'conversation/opened', chat: sessionChat, loading: false })

    expect(result.current.text).toBe('typed during load')
    expect(readDraft('conversation/opened')).toBe('typed during load')
    expect(readDraft('new/note-a')).toBe('')
    expect(readUnsent('conversation/opened')).toHaveLength(1)
    expect(readUnsent('conversation/opened')[0]).toMatchObject({
      conversationId: 'opened',
      text: 'old session draft',
    })
  })

  it('keeps a note draft when the slot already holds text and moves it into an empty slot', async () => {
    localStorage.setItem('swl_chat_draft:note-a', 'old note draft')
    writeDraft(SLOT, 'new slot text')
    const { result, rerender, initial } = setup()
    await waitFor(() => expect(result.current.draftRestoreFailed).toBe(false))
    expect(result.current.text).toBe('new slot text')
    expect(localStorage.getItem('swl_chat_draft:note-a')).toBe('old note draft')
    expect(readDraft(SLOT)).toBe('new slot text')

    rerender({ ...initial, slot: 'conversation/empty', chat: { id: 'empty' } })
    await waitFor(() => expect(result.current.text).toBe('old note draft'))
    expect(readDraft('conversation/empty')).toBe('old note draft')
    expect(localStorage.getItem('swl_chat_draft:note-a')).toBeNull()
  })

  it('keeps the old note draft when writing it into the slot fails', async () => {
    localStorage.setItem('swl_chat_draft:note-a', 'old note draft')
    const original = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === `swl_chat_draft_v3:${SLOT}`) throw new Error('quota')
      original.call(this, key, value)
    })
    try {
      const { result } = setup()
      await waitFor(() => expect(result.current.draftRestoreFailed).toBe(true))
      expect(localStorage.getItem('swl_chat_draft:note-a')).toBe('old note draft')
      expect(readDraft(SLOT)).toBe('')
    } finally {
      spy.mockRestore()
    }
  })

  it('reloads the slot plain draft and leaves editing when the session object changes in the same slot', () => {
    writeDraft('new/note-a', 'plain draft')
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat: { id: null } })
    act(() => result.current.beginEdit(userQuestion({ id: 'q1' }), ''))
    act(() => result.current.setText('edited'))
    expect(readEditDraft('new/note-a')).toMatchObject({ conversationId: '', text: 'edited' })

    rerender({ ...initial, chat: { id: null } })

    expect(result.current.editing).toBeNull()
    expect(result.current.text).toBe('plain draft')
    expect(readEditDraft('new/note-a')).toMatchObject({ conversationId: '', text: 'edited' })
  })

  it('restores the slot plain draft on a session change in the same slot under StrictMode', () => {
    writeDraft('new/note-a', 'plain draft')
    const initial: ChatComposerOptions = {
      slot: 'new/note-a',
      noteId: 'note-a',
      chat: { id: null },
      loading: false,
    }
    const { result, rerender } = renderHook((props: ChatComposerOptions) => useChatComposer(props), {
      initialProps: initial,
      wrapper: StrictMode,
    })
    act(() => result.current.beginEdit(userQuestion({ id: 'q1' }), ''))
    act(() => result.current.setText('edited'))

    rerender({ ...initial, chat: { id: null } })

    expect(result.current.editing).toBeNull()
    expect(result.current.text).toBe('plain draft')
  })

  it('keeps an upload in flight when the session object changes in the same slot', async () => {
    const pending = deferred<ChatAttachment>()
    api.uploadChatAttachment.mockReturnValueOnce(pending.promise)
    const { result, rerender, initial } = setup({ slot: 'new/note-a', noteId: 'note-a', chat: { id: null } })
    act(() => result.current.addFiles([uploadFile('slow.png')]))
    expect(result.current.uploading).toBe(true)

    rerender({ ...initial, slot: 'new/note-a', chat: { id: null } })
    await act(async () => {
      pending.resolve(attachment('srv-slow', 'slow.png'))
    })

    await waitFor(() => expect(result.current.readyAttachments).toEqual([attachment('srv-slow', 'slow.png')]))
    expect(readDraftAttachments('new/note-a')).toEqual([attachment('srv-slow', 'slow.png')])
  })

  it('carries input typed in the opening slot through note selection into the opened conversation', async () => {
    const pending = deferred<ChatAttachment>()
    api.uploadChatAttachment.mockReturnValueOnce(pending.promise)
    const draftChat = { id: null as string | null }
    const opening = openingSlot('note')
    const { result, rerender, initial } = setup({
      slot: opening,
      noteId: null,
      chat: draftChat,
      loading: false,
      openingSlot: opening,
    })
    act(() => result.current.setText('typed while opening'))
    act(() => result.current.setQuote(QUOTE_A))
    act(() => result.current.addFiles([uploadFile('slow.png')]))
    expect(result.current.attachments[0]).toMatchObject({ name: 'slow.png', status: 'uploading' })

    rerender({ ...initial, slot: 'new/n1', noteId: 'n1', chat: draftChat, loading: false })
    rerender({ ...initial, slot: 'new/n1', noteId: 'n1', chat: { id: null }, loading: true })
    rerender({ ...initial, slot: 'conversation/c1', noteId: 'n1', chat: { id: 'c1' }, loading: false })

    expect(result.current.text).toBe('typed while opening')
    expect(result.current.quote).toEqual(QUOTE_A)
    expect(result.current.attachments[0]).toMatchObject({ name: 'slow.png', status: 'uploading' })

    await act(async () => {
      pending.resolve(attachment('srv-slow', 'slow.png'))
    })
    await waitFor(() =>
      expect(result.current.readyAttachments).toEqual([attachment('srv-slow', 'slow.png')]),
    )
    expect(readDraft('conversation/c1')).toBe('typed while opening')
    expect(readQuote('conversation/c1')).toEqual(QUOTE_A)
    expect(readDraftAttachments('conversation/c1')).toEqual([attachment('srv-slow', 'slow.png')])
    expect(readDraft(opening)).toBe('')
    expect(readDraft('new/n1')).toBe('')
  })

  it('stores the opened conversation draft as unsent when opening input arrives there', () => {
    writeDraft('conversation/c1', 'old conversation draft')
    const opening = openingSlot('note')
    const draftChat = { id: null as string | null }
    const { result, rerender, initial } = setup({
      slot: opening,
      noteId: null,
      chat: draftChat,
      loading: false,
      openingSlot: opening,
    })
    act(() => result.current.setText('opening text'))
    rerender({ ...initial, slot: 'new/n1', noteId: 'n1', chat: draftChat, loading: false })
    rerender({ ...initial, slot: 'new/n1', noteId: 'n1', chat: { id: null }, loading: true })
    rerender({ ...initial, slot: 'conversation/c1', noteId: 'n1', chat: { id: 'c1' }, loading: false })

    expect(result.current.text).toBe('opening text')
    expect(readUnsent('conversation/c1')).toHaveLength(1)
    expect(readUnsent('conversation/c1')[0]).toMatchObject({
      conversationId: 'c1',
      text: 'old conversation draft',
    })
  })

  it('moves opening input stored before mount into the new-chat slot', () => {
    const opening = openingSlot('note')
    writeDraft(opening, 'typed before mount')
    const { result } = setup({
      slot: 'new/n1',
      noteId: 'n1',
      chat: { id: null },
      loading: false,
      openingSlot: opening,
    })

    expect(result.current.text).toBe('typed before mount')
    expect(readDraft(opening)).toBe('')
    expect(readDraft('new/n1')).toBe('typed before mount')
  })

  it('restores the new-chat draft when the opening slot is empty', () => {
    const opening = openingSlot('note')
    writeDraft('new/n1', 'own draft')
    const { result, rerender, initial } = setup({
      slot: opening,
      noteId: null,
      chat: { id: null },
      loading: false,
      openingSlot: opening,
    })

    rerender({ ...initial, slot: 'new/n1', noteId: 'n1' })

    expect(result.current.text).toBe('own draft')
    expect(readDraft(opening)).toBe('')
  })

  it('keeps opening input when the slot has no note yet', () => {
    const opening = openingSlot('note')
    const chat = { id: null }
    const { result, rerender, initial } = setup({
      slot: opening,
      noteId: null,
      chat,
      loading: false,
      openingSlot: opening,
    })
    act(() => result.current.setText('still here'))
    rerender({ ...initial, slot: 'new/', noteId: null, chat })

    expect(result.current.text).toBe('still here')
    expect(readDraft('new/')).toBe('still here')
    expect(readDraft(opening)).toBe('')
  })
})
