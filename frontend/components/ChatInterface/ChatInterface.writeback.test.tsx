/**
 * Chat write-back: "Insert into note" on answers, "Rewrite selected paragraph" requests, and the
 * diff review that turns a rewrite answer into an edit of the note.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { NoteEditResult, NoteWriteback } from '../../types/noteWriteback'
import { ChatInterface } from './ChatInterface'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../../services/api', () => ({
  apiService: {
    startTurn: vi.fn(),
    listConversations: vi.fn(),
    getConversation: vi.fn(),
    appendConversationMessages: vi.fn(),
    createConversation: vi.fn(),
    chatAttachmentExists: vi.fn(async () => true),
  },
}))
const catalog = vi.hoisted(() => ({
  sources: [
    {
      source: 'openai',
      provider_id: 'pi',
      endpoint_id: 'openai',
      label: 'OpenAI',
      kind: 'endpoint',
      driver: 'openai_chat',
      is_default: true,
      usable: true,
      code: '',
      reason: '',
      models: [{ id: 'gpt-4', label: 'GPT-4', thinking_options: [], blocked: {} }],
    },
  ],
  status: 'ready',
  error: null,
  refresh: vi.fn(async () => undefined),
}))
vi.mock('../../contexts/ModelCatalogContext', () => ({ useModelCatalog: () => catalog }))
vi.mock('../../contexts/TokenContext', () => ({ useToken: () => ({ refreshBalance: vi.fn() }) }))
vi.mock('./ChatHeader', () => ({ ChatHeader: () => <div data-testid="chat-header" /> }))
vi.mock('../UserModelSelector', () => ({ UserModelSelector: () => <span data-testid="user-model-selector">model</span> }))
// The delete toast needs the app's notification provider; this component tree mounts without one.
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }),
}))

import { apiService } from '../../services/api'

const HASH = 'a1b2c3d4e5f60718'
const ORIGINAL = `The cat sat down. <span data-citation="" data-hash="${HASH}" data-page="4" data-label="p.4"></span>`
const SAVED: NoteEditResult = { status: 'saved' }

function makeWriteback(overrides: Partial<NoteWriteback> = {}): NoteWriteback {
  return {
    insertBelowSelection: vi.fn(async () => SAVED),
    selectedParagraph: vi.fn(() => ({ markdown: ORIGINAL, target: 'target-1' })),
    replaceParagraph: vi.fn(async () => SAVED),
    ...overrides,
  }
}

vi.mock('../../services/agentTurns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentTurns')>()),
  followTurn: vi.fn(),
  warmAgent: vi.fn(),
}))
import { followTurn } from '../../services/agentTurns'
import type { StartTurnRequest } from '../../services/api'

function answerWith(content: string): void {
  ;(apiService.startTurn as Mock).mockImplementationOnce(async (conversationId: string, request: StartTurnRequest) => ({
    turn: {
      conversationId,
      id: request.turn_id,
      parentId: request.user_message?.id,
      status: 'running',
      rewriteOf: request.rewrite_of,
      model: request.model,
    },
    conversation: { id: conversationId, title: 'Chat', message_count: 1 },
  }))
  vi.mocked(followTurn).mockResolvedValueOnce({
    status: 'completed',
    content,
    steps: [],
    meta: {},
    lost: false,
    clientError: false,
    outputTruncated: false,
  })
}

function selection(model = 'gpt-4', provider = 'openai') {
  return { model, provider, thinking: '', select: vi.fn() }
}

function renderChat(noteWriteback?: NoteWriteback) {
  return render(
    <ChatInterface selection={selection()} noteId="note-1" noteWriteback={noteWriteback} />,
  )
}

async function ask(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  await user.type(screen.getByPlaceholderText('Ask anything...'), text)
  await user.click(screen.getByRole('button', { name: 'Send message' }))
}

describe('ChatInterface write-back', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    ;(apiService.listConversations as Mock).mockResolvedValue([])
  })

  it('keeps a detached conversation free of the open note and saves turns into it', async () => {
    const user = userEvent.setup()
    localStorage.setItem('swl_chat_draft:note-1', 'private note input')
    ;(apiService.getConversation as Mock).mockResolvedValue({
      id: 'conv-detached',
      title: 'Detached chat',
      date: '2026-12-10T08:00:00+00:00',
      updated_at: '2026-12-10T08:00:00+00:00',
      note_id: null,
      model: null,
      messages: [
        { id: 'd1', role: 'user', content: 'earlier question', timestamp: '2026-12-10T08:00:00Z', parent_id: null },
      ],
    })
    ;(apiService.appendConversationMessages as Mock).mockResolvedValue({ id: 'conv-detached' })
    answerWith('Detached answer.')
    render(
      <ChatInterface
        selection={selection()}
        noteId="note-1"
        noteWriteback={makeWriteback()}
        openSession={{ sessionId: 'conv-detached', nonce: 1 }}
      />,
    )
    await screen.findByText('earlier question')
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')

    await ask(user, 'follow up')
    await screen.findByText('Detached answer.')

    expect(localStorage.getItem('swl_chat_draft:note-1')).toBe('private note input')
    expect(screen.queryByRole('button', { name: 'Insert into note' })).not.toBeInTheDocument()
    const [id, request] = (apiService.startTurn as Mock).mock.calls[0]
    expect(id).toBe('conv-detached')
    expect(request.create).toBeUndefined()
    expect(request.document_scope).toBeUndefined()
    expect(request.resource_scope).toBeUndefined()
    expect(request.user_message).toMatchObject({ content: 'follow up', parent_id: 'd1' })
    expect(request.user_message.quoted_text).toBeUndefined()
    expect(apiService.appendConversationMessages).not.toHaveBeenCalled()
  })

  it('treats a conversation stored under a prefixed composite key as detached', async () => {
    const user = userEvent.setup()
    ;(apiService.getConversation as Mock).mockResolvedValue({
      id: 'conv-prefixed',
      title: 'Prefixed chat',
      date: '2026-12-10T08:00:00+00:00',
      updated_at: '2026-12-10T08:00:00+00:00',
      note_id: 'note-1-old-title.md',
      model: null,
      messages: [
        { id: 'p1', role: 'user', content: 'earlier question', timestamp: '2026-12-10T08:00:00Z', parent_id: null },
      ],
    })
    ;(apiService.appendConversationMessages as Mock).mockResolvedValue({ id: 'conv-prefixed' })
    answerWith('Detached answer.')
    render(
      <ChatInterface
        selection={selection()}
        noteId="note-1"
        resourceScope={{ kind: 'html_note', task_id: 'note-1', file_name: 'note.md' }}
        noteWriteback={makeWriteback()}
        openSession={{ sessionId: 'conv-prefixed', nonce: 1 }}
      />,
    )
    await screen.findByText('earlier question')

    await ask(user, 'follow up')
    await screen.findByText('Detached answer.')

    const [id, request] = (apiService.startTurn as Mock).mock.calls[0]
    expect(id).toBe('conv-prefixed')
    expect(request.document_scope).toBeUndefined()
    expect(request.resource_scope).toBeUndefined()
    expect(request.user_message.parent_id).toBe('p1')
  })

  it('offers no write-back controls without an editable note', async () => {
    const user = userEvent.setup()
    answerWith('An explanation.')
    renderChat()
    await ask(user, 'Explain entropy')
    await screen.findByText('An explanation.')
    expect(screen.queryByRole('button', { name: 'Insert into note' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rewrite selected paragraph' })).not.toBeInTheDocument()
  })

  it('inserts an answer as note markdown with slide markers turned into citations, then confirms the save', async () => {
    const user = userEvent.setup()
    const noteWriteback = makeWriteback()
    answerWith(`Entropy counts microstates *slides-[${HASH}_005]*.`)
    renderChat(noteWriteback)
    await ask(user, 'Explain entropy')
    await screen.findByText(/Entropy counts microstates/)

    const insertButtons = screen.getAllByRole('button', { name: 'Insert into note' })
    expect(insertButtons).toHaveLength(1)
    await user.click(insertButtons[0])

    expect(noteWriteback.insertBelowSelection).toHaveBeenCalledWith(
      `Entropy counts microstates <span data-citation="" data-hash="${HASH}" data-page="5" data-label="p.5"></span>.`,
      'From Chat',
    )
    expect(await screen.findByRole('status')).toHaveTextContent('Inserted into the note and saved.')
  })

  it('tells the user to resolve a version conflict after an insert', async () => {
    const user = userEvent.setup()
    const noteWriteback = makeWriteback({ insertBelowSelection: vi.fn(async () => ({ status: 'conflict' as const })) })
    answerWith('An explanation.')
    renderChat(noteWriteback)
    await ask(user, 'Explain')
    await user.click(await screen.findByRole('button', { name: 'Insert into note' }))
    expect(await screen.findByRole('status')).toHaveTextContent('version conflict')
  })

  it('tells the user when the insert is in the note but the save failed', async () => {
    const user = userEvent.setup()
    const noteWriteback = makeWriteback({ insertBelowSelection: vi.fn(async () => ({ status: 'error' as const })) })
    answerWith('An explanation.')
    renderChat(noteWriteback)
    await ask(user, 'Explain')
    await user.click(await screen.findByRole('button', { name: 'Insert into note' }))
    expect(await screen.findByRole('status')).toHaveTextContent('saving failed')
  })

  describe('rewrite suggestions', () => {
    async function rewriteAndOpenDiff(noteWriteback: NoteWriteback) {
      const user = userEvent.setup()
      answerWith(`The dog sat down. *slides-[${HASH}_004]*`)
      renderChat(noteWriteback)
      await user.type(screen.getByPlaceholderText('Ask anything...'), 'shorter please')
      await user.click(screen.getByRole('button', { name: 'Rewrite selected paragraph' }))
      await user.click(await screen.findByRole('button', { name: 'Apply as edit' }))
      return { user, dialog: await screen.findByRole('dialog', { name: 'Review suggested edit' }) }
    }

    it('disables rewriting until a model is selected', async () => {
      const props = { noteWriteback: makeWriteback() }
      const { rerender } = render(<ChatInterface {...props} selection={selection('', '')} />)
      const rewrite = screen.getByRole('button', { name: 'Rewrite selected paragraph' })
      expect(rewrite).toBeDisabled()
      rerender(<ChatInterface {...props} selection={selection()} />)
      expect(rewrite).toBeEnabled()
    })

    it('sends the selected paragraph with a rewrite instruction and marks only that answer as an edit suggestion', async () => {
      const noteWriteback = makeWriteback()
      const user = userEvent.setup()
      answerWith('The dog sat down.')
      renderChat(noteWriteback)
      await user.type(screen.getByPlaceholderText('Ask anything...'), 'shorter please')
      await user.click(screen.getByRole('button', { name: 'Rewrite selected paragraph' }))

      await waitFor(() => expect(apiService.startTurn).toHaveBeenCalledTimes(1))
      const request = (apiService.startTurn as Mock).mock.calls[0][1]
      expect(request.rewrite_of).toBe(ORIGINAL)
      expect(request.user_message.quoted_text).toBe(`The cat sat down. *slides-[${HASH}_004]*`)
      expect(request.user_message.content).toContain('shorter please')
      expect(request.user_message.content).toMatch(/only the rewritten paragraph/i)
      expect(screen.getAllByRole('button', { name: 'Apply as edit' })).toHaveLength(1)

      answerWith('A plain answer.')
      await ask(user, 'And what else?')
      await screen.findByText('A plain answer.')
      expect(screen.getAllByRole('button', { name: 'Apply as edit' })).toHaveLength(1)
      expect(screen.getAllByRole('button', { name: 'Insert into note' })).toHaveLength(2)
    })

    it('carries the rewrite target through editing the rewrite question to its new answer', async () => {
      const noteWriteback = makeWriteback()
      const user = userEvent.setup()
      answerWith(`The dog sat down. *slides-[${HASH}_004]*`)
      renderChat(noteWriteback)
      await user.type(screen.getByPlaceholderText('Ask anything...'), 'shorter please')
      await user.click(screen.getByRole('button', { name: 'Rewrite selected paragraph' }))
      await screen.findByRole('button', { name: 'Apply as edit' })

      await user.click(screen.getByRole('button', { name: 'Edit' }))
      answerWith('The hound sat down.')
      await user.click(screen.getByRole('button', { name: 'Send message' }))
      await waitFor(() => expect(apiService.startTurn).toHaveBeenCalledTimes(2))
      expect((apiService.startTurn as Mock).mock.calls[1][1].rewrite_of).toBe(ORIGINAL)
      await screen.findByText('The hound sat down.')
      await user.click(screen.getByRole('button', { name: 'Apply as edit' }))
      const dialog = await screen.findByRole('dialog', { name: 'Review suggested edit' })
      await user.click(within(dialog).getByRole('button', { name: 'Accept' }))

      expect(noteWriteback.replaceParagraph).toHaveBeenCalledWith(ORIGINAL, 'The hound sat down.', 'target-1')
    })

    it('asks for a selection when no paragraph is selected and sends nothing', async () => {
      const user = userEvent.setup()
      renderChat(makeWriteback({ selectedParagraph: vi.fn(() => null) }))
      await user.click(screen.getByRole('button', { name: 'Rewrite selected paragraph' }))
      expect(await screen.findByRole('status')).toHaveTextContent('Select text inside a paragraph')
      expect(apiService.startTurn).not.toHaveBeenCalled()
    })

    it('shows the diff and writes the accepted suggestion through the note write-back, citations as pills', async () => {
      const noteWriteback = makeWriteback()
      const { user, dialog } = await rewriteAndOpenDiff(noteWriteback)
      expect(dialog.querySelector('del')?.textContent).toBe('cat')
      expect(dialog.querySelector('ins')?.textContent).toBe('dog')
      expect(dialog).toHaveTextContent('[p.4]')
      expect(noteWriteback.replaceParagraph).not.toHaveBeenCalled()

      await user.click(within(dialog).getByRole('button', { name: 'Accept' }))
      expect(noteWriteback.replaceParagraph).toHaveBeenCalledWith(
        ORIGINAL,
        `The dog sat down. <span data-citation="" data-hash="${HASH}" data-page="4" data-label="p.4"></span>`,
        'target-1',
      )
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.getByRole('status')).toHaveTextContent('Edit applied and saved.')
    })

    it('leaves the note untouched when the suggestion is rejected', async () => {
      const noteWriteback = makeWriteback()
      const { user, dialog } = await rewriteAndOpenDiff(noteWriteback)
      await user.click(within(dialog).getByRole('button', { name: 'Reject' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(noteWriteback.replaceParagraph).not.toHaveBeenCalled()
      expect(noteWriteback.insertBelowSelection).not.toHaveBeenCalled()
    })

    it('explains that the paragraph changed and offers only Close', async () => {
      const noteWriteback = makeWriteback({ replaceParagraph: vi.fn(async () => ({ status: 'changed' as const })) })
      const { user, dialog } = await rewriteAndOpenDiff(noteWriteback)
      await user.click(within(dialog).getByRole('button', { name: 'Accept' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('changed since')
      expect(within(dialog).getByRole('button', { name: 'Accept' })).toBeDisabled()
      await user.click(within(dialog).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('reports a version conflict after accepting and closes the dialog', async () => {
      const noteWriteback = makeWriteback({ replaceParagraph: vi.fn(async () => ({ status: 'conflict' as const })) })
      const { user, dialog } = await rewriteAndOpenDiff(noteWriteback)
      await user.click(within(dialog).getByRole('button', { name: 'Accept' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.getByRole('status')).toHaveTextContent('version conflict')
    })
  })
})
