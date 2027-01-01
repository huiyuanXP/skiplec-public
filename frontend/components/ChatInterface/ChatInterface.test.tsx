/**
 * Tests for ChatInterface component.
 * Covers basic rendering, message submission, quoted context,
 * and token balance refresh.
 */
import * as suggestedPromptsModule from '../../hooks/useSuggestedPrompts'
import { errorCases, setTestLanguage, testLocale, translateWithKeyLabels, unknownError } from '@/test/localeI18n'
import { StrictMode, useCallback, useState } from 'react'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import {
  followTurn,
  stopTurn,
  warmAgent,
  applyTurnEvent,
  type SettledTurn,
  type TurnSnapshot,
} from '../../services/agentTurns'
import { ReplyNotReplaceableError, TurnActiveError } from '../../services/api/chatApi'
import { startSessionTurn, type SessionTurnRequest } from '../../services/chatHistoryService'
import { trackTokenDeducted, trackChatMessageSent } from '../../lib/analytics'
import { ApiError, toApiError } from '../../services/api/client'
import { ModelDefaultsProvider } from '../../contexts/ModelDefaultsContext'
import { ProfilesProvider } from '../../contexts/ProfilesContext'
import { useCourseNoteSelection } from '../../pages/HtmlNotes/useCourseNoteSelection'
import { useNoteManagement } from '../../pages/HtmlNotes/useNoteManagement'
import { DefaultModelsSettings } from '../../pages/Settings/DefaultModelsSettings'
import { ProfilesSettings } from '../../pages/Settings/ProfilesSettings'
import { ChatInterface, type ChatInterfaceProps } from './ChatInterface'

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () =>
    testLocale ?? {
      t: translateWithKeyLabels,
      i18n: { language: 'en' },
    },
}))

vi.mock('lucide-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lucide-react')>()),
  ArrowUp: () => <div data-testid="arrow-up-icon" />,
  ArrowDown: () => <div data-testid="arrow-down-icon" />,
  Square: () => <div data-testid="stop-icon" />,
  RotateCcw: () => <div data-testid="retry-icon" />,
  ChevronLeft: () => <div data-testid="chevron-left-icon" />,
  ChevronRight: () => <div data-testid="chevron-right-icon" />,
  ChevronDown: () => <div data-testid="chevron-down-icon" />,
  Layers: () => <div data-testid="layers-icon" />,
  Loader2: () => <div data-testid="loader-icon" />,
  Paperclip: () => <div data-testid="paperclip-icon" />,
  X: () => <div data-testid="x-icon" />,
}))

// Mock react-router-dom
const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

// Mock scrollIntoView
Element.prototype.scrollIntoView = vi.fn()

const settings = vi.hoisted(() => ({
  getModelDefaults: vi.fn(),
  getProfiles: vi.fn(),
  getAgentProviders: vi.fn(),
  updateProfile: vi.fn(),
}))

vi.mock('../../services/api', () => ({
  apiService: {
    ...settings,
    getConversation: vi.fn(),
    getChatInstruction: vi.fn(async () => ({
      instruction: '',
      default_instruction: 'Default instruction.',
      is_custom: false,
      max_length: 4000,
    })),
    uploadChatAttachment: vi.fn(),
    deleteChatAttachment: vi.fn(async () => undefined),
    chatAttachmentExists: vi.fn(async () => true),
    listCourses: vi.fn(async () => []),
    listHtmlNotes: vi.fn(async () => []),
    listChatNoteIds: vi.fn(async () => ({})),
  },
}))

// Import apiService after mock setup
import { apiService } from '../../services/api'
import type { ModelCatalogSource } from '../../services/api/types'
import {
  openingSlot,
  readDraft,
  readDraftAttachments,
  readEditDraft,
  readQuote,
  readUnsent,
  resetLegacyDraftMigration,
  saveUnsent,
  writeDraft,
  writeEditDraft,
  writeQuote,
} from './chatDraft'
import {
  appendTurn,
  clearMessageFeedback,
  createSession,
  deleteSession,
  exportConversation,
  getSession,
  getSessionsForNote,
  importLegacySessions,
  renameSession,
  saveConversationAsNote,
  setMessageFeedback,
  setSessionModel,
  setSessionExtras,
} from '../../services/chatHistoryService'

// Mock TokenContext
const mockRefreshBalance = vi.fn()
let mockChatModels: { id: string; name: string; endpoint_id: string }[] = []
let mockConfigStatus = 'ready'
let mockCatalogStatus: 'loading' | 'ready' | 'failed' = 'ready'
let mockCatalogError: string | null = null
let mockCatalogSources: ModelCatalogSource[] | null = null
const mockCatalogRefresh = vi.hoisted(() => vi.fn(async () => undefined))

function catalogSource(
  source: string,
  models: Array<
    | string
    | {
        id: string
        label?: string
        thinking_options?: string[]
        blocked?: Record<string, { code: string; reason: string }>
      }
  >,
  options: Partial<ModelCatalogSource> = {},
): ModelCatalogSource {
  return {
    source,
    provider_id: 'pi',
    endpoint_id: source,
    label: source,
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    ...options,
    models: models.map((model) =>
      typeof model === 'string'
        ? { id: model, label: model, thinking_options: [], blocked: {} }
        : {
            id: model.id,
            label: model.label ?? model.id,
            thinking_options: (model.thinking_options ?? []).map((id) => ({ id, label: id })),
            blocked: model.blocked ?? {},
          },
    ),
  }
}

function catalogSources(): ModelCatalogSource[] {
  if (mockCatalogSources) return mockCatalogSources
  const grouped = new Map<string, string[]>([['openai', ['gpt-4', 'gpt-5']]])
  for (const model of mockChatModels) {
    const list = grouped.get(model.endpoint_id) ?? []
    if (!list.includes(model.id)) list.push(model.id)
    grouped.set(model.endpoint_id, list)
  }
  return [...grouped].map(([source, models]) => catalogSource(source, models))
}

function selection(model = 'gpt-4', provider = 'openai', thinking = '', select = vi.fn()) {
  return { model, provider, thinking, select }
}

function SelectionHost({
  initial,
  ...props
}: Omit<ChatInterfaceProps, 'selection'> & {
  initial: { model: string; provider: string; thinking: string }
}) {
  const [current, setCurrent] = useState(initial)
  const select = useCallback(
    (model: string, provider: string, thinking = '') => {
      setCurrent(model ? { model, provider, thinking } : initial)
    },
    [initial],
  )
  return <ChatInterface {...props} selection={{ ...current, select }} />
}
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => ({
    configStatus: mockConfigStatus,
    endpoints: [
      { endpoint_id: 'openai' },
      { endpoint_id: 'studio' },
      { endpoint_id: 'off', enabled: false },
      ...mockChatModels.map(({ endpoint_id }) => ({ endpoint_id })),
    ],
  }),
  useEndpointConfig: () => ({
    configStatus: mockConfigStatus,
    endpoints: [{ endpoint_id: 'openai', display_name: 'OpenAI', model_ids: mockChatModels.map(({ id }) => id) }],
  }),
}))

vi.mock('../../contexts/ModelCatalogContext', () => {
  const catalog = () => ({
    sources: catalogSources(),
    status: mockCatalogStatus,
    error: mockCatalogError,
    refresh: mockCatalogRefresh,
  })
  return {
    useModelCatalog: catalog,
    useOptionalModelCatalog: catalog,
  }
})

vi.mock('../../contexts/AuthContext', () => ({
  IS_LOCAL_AUTH_MODE: true,
  useAuth: () => ({ user: { username: 'reader' }, isLoading: false }),
}))

const cache = vi.hoisted(() => ({
  fetchNotesList: vi.fn(async () => [{ task_id: 'note-a', file_name: 'note.html', course_id: 'course', mtime: 1 }]),
  fetchAllPagesJson: vi.fn(async () => null),
}))
vi.mock('../../contexts/CacheContext', () => ({ useCache: () => cache }))

vi.mock('../../contexts/TokenContext', () => ({
  useToken: () => ({
    balance: 1000,
    loading: false,
    error: null,
    refreshBalance: mockRefreshBalance,
  }),
}))

// Mock chatHistoryService (the server-side history client)
vi.mock('../../services/chatHistoryService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/chatHistoryService')>()),
  startSessionTurn: vi.fn(),
  getSessionsForNote: vi.fn(async () => []),
  getSession: vi.fn(async () => null),
  createSession: vi.fn(async (noteId: string, first: { title: string; model?: string; messages: unknown[] }) => ({
    id: 'created-1',
    noteId,
    title: first.title,
    model: first.model ?? null,
    messages: first.messages,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })),
  appendTurn: vi.fn(async (id: string) => ({
    id,
    noteId: 'note-a',
    title: 'saved',
    messageCount: 2,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })),
  renameSession: vi.fn(async () => undefined),
  deleteSession: vi.fn(async () => undefined),
  setSessionModel: vi.fn(async () => undefined),
  setSessionExtras: vi.fn(async () => undefined),
  setMessageFeedback: vi.fn(async (_id: string, _messageId: string, rating: 'up' | 'down', reason?: string) => ({
    rating,
    ...(reason ? { reason } : {}),
  })),
  clearMessageFeedback: vi.fn(async () => undefined),
  exportConversation: vi.fn(async () => ({ fileName: 'Chat.md', content: '# Chat\n\n## User\n\nquestion\n' })),
  saveConversationAsNote: vi.fn(async () => ({ taskId: 'chat-1', fileName: 'Chat.md', title: 'Chat' })),
  importLegacySessions: vi.fn(async () => 0),
}))

// The delete toast needs the app's notification provider; this component tree mounts without one.
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }),
}))

// Mock QuotedContextPopup
vi.mock('../QuotedContextPopup', () => ({
  QuotedContextPopup: ({ context, position, onContextChange, onConfirm, onDismiss }: any) => (
    <div data-testid="quoted-context-popup" data-has-position={position ? 'true' : 'false'}>
      <span>{context?.text}</span>
      <button data-testid="edit-quote" onClick={() => onContextChange?.({ html: '<p>Edited</p>', text: 'Edited' })}>
        Edit
      </button>
      <button data-testid="confirm-quote" onClick={onConfirm}>
        Confirm
      </button>
      <button data-testid="dismiss-quote" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  ),
}))

// Mock ChatHeader
vi.mock('./ChatHeader', () => ({
  ChatHeader: ({
    sessions,
    activeSessionId,
    onSelectSession,
    onNewChat,
    onRenameSession,
    onDeleteSession,
    onExportMarkdown,
    onSaveAsNote,
    onOpenInstructions,
    hasCustomInstruction,
    onCustomizeSuggestedPrompts,
  }: any) => (
    <div data-testid="chat-header" data-custom-instruction={hasCustomInstruction ? 'true' : 'false'}>
      <span data-testid="active-session">{activeSessionId ?? 'draft'}</span>
      {onCustomizeSuggestedPrompts && (
        <button data-testid="customize-suggested-questions" onClick={onCustomizeSuggestedPrompts}>
          Customize suggested questions
        </button>
      )}
      {onOpenInstructions && (
        <button data-testid="open-instructions" onClick={onOpenInstructions}>
          Chat instructions
        </button>
      )}
      {onExportMarkdown && (
        <button data-testid="export-markdown" onClick={onExportMarkdown}>
          Export Markdown
        </button>
      )}
      {onSaveAsNote && (
        <button data-testid="save-as-note" onClick={onSaveAsNote}>
          Save as note
        </button>
      )}
      <button data-testid="new-chat" onClick={onNewChat}>
        New
      </button>
      {sessions.map((session: any) => (
        <span key={session.id}>
          <button data-testid={`select-${session.id}`} onClick={() => onSelectSession(session.id)}>
            {session.title}
          </button>
          <button data-testid={`rename-${session.id}`} onClick={() => onRenameSession(session.id, 'Renamed')}>
            Rename
          </button>
          <button data-testid={`delete-${session.id}`} onClick={() => onDeleteSession(session.id)}>
            Delete
          </button>
        </span>
      ))}
    </div>
  ),
}))

vi.mock('../UserModelSelector', () => ({
  UserModelSelector: ({
    selectedModel,
    selectedProvider,
    selectedThinking,
    onModelSelect,
    variant,
    purpose,
    disabled,
  }: any) => (
    <span
      data-testid="model-selector"
      data-purpose={purpose}
      data-variant={variant}
      data-disabled={Boolean(disabled)}
    >
      <span data-testid="selected-model" data-provider={selectedProvider} data-thinking={selectedThinking}>
        {selectedModel}
      </span>
      <button data-testid="pick-model" onClick={() => onModelSelect('gpt-5', 'openai')}>
        Pick model
      </button>
      <button data-testid="pick-agent" onClick={() => onModelSelect('claude-sonnet', 'agent:claude')}>
        Pick agent
      </button>
    </span>
  ),
}))

// Expose the message content and actions without mounting the Markdown renderer.
vi.mock('./MessageBubble', () => ({
  MessageBubble: ({
    role,
    content,
    isStreaming,
    steps,
    status,
    error,
    onRetry,
    onRegenerate,
    onEdit,
    branch,
    feedback,
    onFeedback,
    usage,
    attachments,
    sources,
    truncated,
    outputTruncated,
  }: any) => (
    <div data-testid={`message-${role}`}>
      <span>{content}</span>
      {attachments?.map((attachment: any) => (
        <span key={attachment.id} data-testid="message-attachment">
          {attachment.name}
        </span>
      ))}
      {sources?.map((source: any) => (
        <span key={`${source.kind}-${source.id}`} data-testid="message-source">
          {source.label}
        </span>
      ))}
      {truncated && <span data-testid="message-truncated">truncated</span>}
      {outputTruncated && <span data-testid="message-output-truncated">incomplete</span>}
      {usage && (
        <span data-testid="message-usage">
          {usage.promptTokens}/{usage.completionTokens}
        </span>
      )}
      {onFeedback && (
        <>
          <button onClick={() => onFeedback(feedback?.rating === 'up' ? null : 'up')}>Like this answer</button>
          <button onClick={() => onFeedback(feedback?.rating === 'down' ? null : 'down')}>Dislike this answer</button>
          {feedback && (
            <span data-testid="feedback-state">
              {feedback.rating}
              {feedback.reason ? `:${feedback.reason}` : ''}
            </span>
          )}
          {feedback && (
            <input
              aria-label="Feedback reason (optional)"
              onKeyDown={(event) => {
                if (event.key === 'Enter') onFeedback(feedback.rating, event.currentTarget.value)
              }}
            />
          )}
        </>
      )}
      {status && <span data-testid={`status-${status}`}>{error}</span>}
      {onRetry && <button onClick={onRetry}>Retry</button>}
      {onRegenerate && <button onClick={onRegenerate}>Regenerate</button>}
      {onEdit && <button onClick={onEdit}>Edit</button>}
      {branch && branch.count > 1 && (
        <div data-testid="message-branch">
          <button
            aria-label="Previous branch"
            disabled={branch.disabled || branch.index <= 1}
            onClick={branch.onPrevious}
          >
            Previous branch
          </button>
          <span data-testid="message-branch-position">
            {branch.index}/{branch.count}
          </span>
          <button
            aria-label="Next branch"
            disabled={branch.disabled || branch.index >= branch.count}
            onClick={branch.onNext}
          >
            Next branch
          </button>
        </div>
      )}
      {steps?.map((step: any) => (
        <span key={step.id} data-testid="agent-step">
          {step.kind === 'tool' ? `${step.tool}:${step.status}` : `note:${step.text}`}
        </span>
      ))}
      {isStreaming && <span data-testid="streaming-indicator" />}
    </div>
  ),
}))

// Mock AgentStepTrail with the same step format as the MessageBubble mock
vi.mock('./AgentStepTrail', () => ({
  AgentStepTrail: ({ steps }: any) => (
    <div>
      {steps.map((step: any) => (
        <span key={step.id} data-testid="agent-step">
          {step.kind === 'tool' ? `${step.tool}:${step.status}` : `note:${step.text}`}
        </span>
      ))}
    </div>
  ),
}))

// Mock TypingIndicator
vi.mock('./TypingIndicator', () => ({
  TypingIndicator: ({ label }: any) => <div data-testid="typing-indicator">{label}</div>,
}))

// Mock QuotedContextBadge
vi.mock('./QuotedContextBadge', () => ({
  QuotedContextBadge: ({ confirmedContext, onUpdateConfirmedContext, quotedText }: any) => (
    <div data-testid="quoted-context-badge">
      {confirmedContext && <span>{confirmedContext.text}</span>}
      {confirmedContext && (
        <button
          data-testid="edit-confirmed-quote"
          onClick={() => onUpdateConfirmedContext?.({ html: '<p>Confirmed edit</p>', text: 'Confirmed edit' })}
        >
          Edit confirmed
        </button>
      )}
      {quotedText && <span>{quotedText}</span>}
    </div>
  ),
}))

vi.mock('../../services/agentTurns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentTurns')>()),
  followTurn: vi.fn(),
  stopTurn: vi.fn(),
  stopSubmitted: vi.fn(async () => undefined),
  warmAgent: vi.fn(),
}))
vi.mock('../../lib/analytics', () => ({ trackTokenDeducted: vi.fn(), trackChatMessageSent: vi.fn() }))

function accepted(conversationId: string, request: SessionTurnRequest) {
  return {
    turn: {
      id: request.turnId,
      conversationId,
      model: request.model,
      provider: request.provider ?? undefined,
      rewriteOf: request.rewriteOf,
      status: 'running' as const,
      parentId: request.userMessage?.id ?? request.parentId ?? null,
    },
    conversation: {
      id: conversationId,
      noteId: request.create?.noteId ?? 'note-a',
      title: request.create?.title ?? 'Chat',
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
    },
  }
}

function settled(overrides: Partial<SettledTurn> = {}): SettledTurn {
  return {
    status: 'completed',
    content: 'Answer',
    steps: [],
    meta: {},
    clientError: false,
    lost: false,
    outputTruncated: false,
    ...overrides,
  }
}

function requestAt(index = 0) {
  return vi.mocked(startSessionTurn).mock.calls[index][1]
}

function controlledStreams() {
  const streams: {
    signal: AbortSignal
    request: SessionTurnRequest
    emit: (
      update: Partial<TurnSnapshot> & Pick<SettledTurn, 'usage'> & { step?: TurnSnapshot['steps'][number] },
    ) => void
    finish: (overrides?: Partial<SettledTurn>) => void
    fail: (error: Error) => void
  }[] = []
  vi.mocked(followTurn).mockImplementation(
    (turnId, { signal, onUpdate }) =>
      new Promise((resolve) => {
        let snapshot: TurnSnapshot = { status: 'running', content: '', steps: [], meta: {} }
        let usage: SettledTurn['usage']
        const finish = (overrides: Partial<SettledTurn> = {}) =>
          resolve(settled({ ...snapshot, status: 'completed', usage, ...overrides }))
        streams.push({
          signal,
          get request() {
            const call = vi.mocked(startSessionTurn).mock.calls.find(([, req]) => req.turnId === turnId)
            if (!call) throw new Error('Expected a submission from this panel')
            return call[1]
          },
          emit({ step, usage: tokens, ...patch }) {
            if (tokens) usage = tokens
            snapshot = step ? applyTurnEvent(snapshot, { type: 'step', step }) : { ...snapshot, ...patch }
            onUpdate(snapshot)
          },
          finish,
          fail: (error) => finish({ status: 'failed', error: error.message }),
        })
      }),
  )
  return streams
}

beforeEach(() => {
  localStorage.clear()
  resetLegacyDraftMigration()
  mockConfigStatus = 'ready'
  mockCatalogStatus = 'ready'
  mockCatalogError = null
  mockCatalogSources = null
  mockCatalogRefresh.mockReset()
  settings.getModelDefaults.mockReset()
  vi.mocked(startSessionTurn)
    .mockReset()
    .mockImplementation(async (id, request) => accepted(id, request))
  vi.mocked(followTurn).mockReset().mockResolvedValue(settled())
  vi.mocked(stopTurn).mockResolvedValue('stopped')
})

describe('ChatInterface - Basic Rendering', () => {
  const defaultProps = {
    selection: selection(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders the chat interface with header and input area', () => {
    const { container } = render(<ChatInterface {...defaultProps} />)

    expect(screen.getByTestId('chat-header')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toBeInTheDocument()
    expect(container).toBeInTheDocument()
  })

  it('opens without a message or suggestions when no document is open', async () => {
    render(<ChatInterface {...defaultProps} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
    expect(screen.queryByTestId('message-assistant')).not.toBeInTheDocument()
    expect(screen.queryByTestId('suggested-questions')).not.toBeInTheDocument()
  })

  it('opens the suggested question settings from the title-row menu even with no suggestions shown', async () => {
    const user = userEvent.setup()
    render(<ChatInterface {...defaultProps} />)
    expect(screen.queryByTestId('suggested-questions')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('customize-suggested-questions'))
    expect(mockNavigate).toHaveBeenCalledWith('/setting?section=ai#suggested-prompts')
  })

  it('renders textarea for message input', () => {
    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    expect(textarea).toBeInTheDocument()
    expect(textarea.tagName).toBe('TEXTAREA')
  })

  it('renders send button with ArrowUp icon', () => {
    render(<ChatInterface {...defaultProps} />)

    const arrowIcon = screen.getByTestId('arrow-up-icon')
    expect(arrowIcon).toBeInTheDocument()
  })

  it('disables send button when no model is selected', () => {
    render(<ChatInterface {...defaultProps} selection={selection('', '')} />)

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    expect(sendBtn).toBeDisabled()
  })

  it('disables send button when input is empty', () => {
    render(<ChatInterface {...defaultProps} />)

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    expect(sendBtn).toBeDisabled()
  })
})

describe('ChatInterface - Message Submission', () => {
  const defaultProps = {
    selection: selection(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('sends message on button click', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Hello world')

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)

      await waitFor(() => {
        expect(startSessionTurn).toHaveBeenCalled()
      })
    }
  })

  it.each(['html_note', 'paper_reader'] as const)(
    'sends a quoted question with the %s reading position',
    async (kind) => {
      const user = userEvent.setup()
      const resourceScope = { kind, task_id: 'task', file_name: 'note.md', current_page: 7 }
      render(
        <ChatInterface {...defaultProps} noteId="task" resourceScope={resourceScope} quotedText="Selected paragraph" />,
      )
      await user.type(screen.getByPlaceholderText('Ask anything...'), 'Explain this{Enter}')
      expect(requestAt()).toMatchObject({
        userMessage: { content: 'Explain this', quotedText: 'Selected paragraph', parentId: null },
        create: { noteId: 'task' },
        documentScope: resourceScope,
        model: 'gpt-4',
        provider: 'openai',
      })
      expect(requestAt()).not.toHaveProperty('resourceScope')
      expect(trackChatMessageSent).toHaveBeenCalledWith({ model: 'gpt-4', has_quoted_context: true })
    },
  )

  it('sends message on Enter key (without shift)', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Test message')

    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })

    await waitFor(() => {
      expect(startSessionTurn).toHaveBeenCalled()
    })
  })

  it('does not send message on Shift+Enter', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Test message')

    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })

    expect(startSessionTurn).not.toHaveBeenCalled()
  })

  it('does not send while the input method is composing', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Test message')

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })

    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('Test message')
  })

  it('does not send empty messages', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)
      expect(startSessionTurn).not.toHaveBeenCalled()
    }
  })

  it('clears input after sending', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...') as HTMLTextAreaElement
    await user.type(textarea, 'Hello world')

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)

      await waitFor(() => {
        expect(textarea.value).toBe('')
      })
    }
  })

  it('swaps the send button for a stop button while sending', async () => {
    const user = userEvent.setup()

    const streams = controlledStreams()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Test')

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
      })
      await act(async () => streams[0].finish())
    }
  })

  it('displays streaming content as it arrives', async () => {
    const user = userEvent.setup()

    const streams = controlledStreams()
    render(<ChatInterface {...defaultProps} />)
    await user.type(screen.getByRole('textbox'), 'Test{Enter}')
    act(() => streams[0].emit({ content: 'Hello' }))
    expect(screen.getByText('Hello')).toBeVisible()
    act(() => streams[0].emit({ content: 'Hello world' }))
    expect(screen.getByText('Hello world')).toBeVisible()
    await act(async () => streams[0].finish({ content: 'Final text' }))
    expect(screen.getByText('Final text')).toBeVisible()
    expect(screen.queryByText('Hello world')).toBeNull()
  })
})

describe('ChatInterface - Agent steps', () => {
  const defaultProps = {
    selection: selection(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  async function sendWithControlledStream() {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const { rerender } = render(<ChatInterface {...defaultProps} />)
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    await user.type(textarea, 'What is entropy?')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    return {
      user,
      textarea,
      rerender: () => rerender(<ChatInterface {...defaultProps} />),
      emit: (update: Parameters<(typeof streams)[number]['emit']>[0]) => act(() => streams[0].emit(update)),
      finish: () => act(async () => streams[0].finish()),
      fail: (error: Error) => act(async () => streams[0].fail(error)),
    }
  }

  const runningStep = {
    kind: 'tool' as const,
    id: 'call-1',
    tool: 'read_current_document',
    status: 'running' as const,
    query: 'entropy',
  }

  it('shows a status line, then live agent steps, and keeps them on the final reply', async () => {
    const stream = await sendWithControlledStream()
    expect(screen.getByTestId('typing-indicator')).toHaveTextContent('Thinking…')

    stream.emit({ content: 'Let me check the document.' })
    stream.emit({ content: '', step: { kind: 'note', id: 'note-1', text: 'Let me check the document.' } })
    stream.emit({ content: '', step: runningStep })
    expect(screen.getAllByTestId('agent-step').map((node) => node.textContent)).toEqual([
      'note:Let me check the document.',
      'read_current_document:running',
    ])
    expect(screen.queryByText('Let me check the document.')).not.toBeInTheDocument()
    expect(screen.queryByTestId('typing-indicator')).not.toBeInTheDocument()

    stream.emit({ content: '', step: { ...runningStep, status: 'done' } })
    expect(screen.getByTestId('typing-indicator')).toHaveTextContent('Writing the answer…')

    stream.emit({ content: 'Entropy measures uncertainty.' })
    await stream.finish()

    expect(screen.getByText('Entropy measures uncertainty.')).toBeInTheDocument()
    expect(screen.queryByTestId('streaming-indicator')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('agent-step').map((node) => node.textContent)).toEqual([
      'note:Let me check the document.',
      'read_current_document:done',
    ])
  })

  it.each([
    [
      'Upstream request timed out',
      '上游请求超时。请重试或选择其他模型。',
      'Upstream request timed out. Try again, or choose another model.',
    ],
    [unknownError, unknownError, unknownError],
  ])('keeps the failed reply readable across languages for %s', async (message, expected, english) => {
    setTestLanguage('zh')
    const stream = await sendWithControlledStream()
    await stream.fail(new Error(message))
    expect(screen.getByText(expected)).toBeVisible()
    expect(screen.getByText('重试')).toBeEnabled()
    setTestLanguage('en')
    stream.rerender()
    expect(screen.getByText(english)).toBeVisible()
  })

  it('keeps the steps taken before a run fails next to the error', async () => {
    const stream = await sendWithControlledStream()

    stream.emit({ content: '', step: runningStep })
    stream.emit({ content: '', step: { ...runningStep, status: 'done' } })
    await stream.fail(new Error('Proxy error: 503'))

    expect(screen.getByText('Proxy error: 503')).toBeInTheDocument()
    expect(screen.getAllByTestId('agent-step').map((node) => node.textContent)).toEqual(['read_current_document:done'])
  })

  it('keeps the input editable while a reply is running', async () => {
    const stream = await sendWithControlledStream()

    expect(stream.textarea).not.toBeDisabled()
    await stream.user.type(stream.textarea, 'next question')
    expect(stream.textarea.value).toBe('next question')
    await stream.finish()
  })
})

describe('ChatInterface - Scroll following', () => {
  const defaultProps = {
    selection: selection(),
  }

  function sessionFor(noteId: string, question: string) {
    return {
      id: `session-${noteId}`,
      noteId,
      title: question,
      messages: [{ id: `msg-${noteId}`, role: 'user', content: question, timestamp: new Date() }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ;(getSessionsForNote as Mock).mockImplementation(async (noteId: string) => [
      sessionFor(noteId, `Question about ${noteId}`),
    ])
    ;(getSession as Mock).mockImplementation(async (id: string) => {
      const noteId = id.replace('session-', '')
      return sessionFor(noteId, `Question about ${noteId}`)
    })
  })

  afterEach(() => {
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  it('opens another conversation at its newest message after the reader scrolled up', async () => {
    const { rerender } = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    const area = (await screen.findByTestId('message-user')).closest('[data-question-id]')!.parentElement!
    Object.defineProperty(area, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(area, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(area, 'scrollTop', { configurable: true, writable: true, value: 100 })
    fireEvent.scroll(area)

    rerender(<ChatInterface {...defaultProps} noteId="note-b" />)

    await waitFor(() => expect(screen.getByTestId('message-user')).toHaveTextContent('Question about note-b'))
    expect(area.scrollTop).toBe(1000)
  })
})

describe('ChatInterface - Quoted Context Integration', () => {
  const defaultProps = {
    selection: selection(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  function sessionSummary(id: string, noteId = 'note-a') {
    return { id, noteId, title: `Chat ${id}`, messageCount: 2, createdAt: 1, updatedAt: 2 }
  }

  function sessionDetail(id: string, noteId = 'note-a') {
    return {
      ...sessionSummary(id, noteId),
      messages: [{ id: 'q-old', role: 'user', content: 'old question', timestamp: new Date(), parentId: null }],
    }
  }

  it('displays quoted context popup when provided', () => {
    const quotedContext = {
      html: '<p>Selected text</p>',
      text: 'Selected text',
    }

    render(<ChatInterface {...defaultProps} quotedContext={quotedContext} />)

    expect(screen.getByTestId('quoted-context-popup')).toBeInTheDocument()
    expect(screen.getByTestId('quoted-context-popup')).toHaveAttribute('data-has-position', 'false')
    expect(screen.getByText('Selected text')).toBeInTheDocument()
  })

  it('calls onClearQuotedContext when context is dismissed', () => {
    const onClearQuotedContext = vi.fn()
    const quotedContext = {
      html: '<p>Test</p>',
      text: 'Test',
    }

    render(
      <ChatInterface {...defaultProps} quotedContext={quotedContext} onClearQuotedContext={onClearQuotedContext} />,
    )

    fireEvent.click(screen.getByTestId('dismiss-quote'))

    expect(onClearQuotedContext).toHaveBeenCalled()
  })

  it('calls onConfirmQuotedContext when context is confirmed', () => {
    const onConfirmQuotedContext = vi.fn()
    const quotedContext = {
      html: '<p>Test</p>',
      text: 'Test',
    }

    render(
      <ChatInterface {...defaultProps} quotedContext={quotedContext} onConfirmQuotedContext={onConfirmQuotedContext} />,
    )

    fireEvent.click(screen.getByTestId('confirm-quote'))

    expect(onConfirmQuotedContext).toHaveBeenCalled()
  })

  it('hides popup after confirming context', () => {
    const quotedContext = {
      html: '<p>Test</p>',
      text: 'Test',
    }

    const { rerender } = render(<ChatInterface {...defaultProps} quotedContext={quotedContext} />)

    expect(screen.getByTestId('quoted-context-popup')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('confirm-quote'))

    // After confirming, popup should hide (quotedContext becomes null in parent)
    rerender(<ChatInterface {...defaultProps} quotedContext={null} />)

    expect(screen.queryByTestId('quoted-context-popup')).not.toBeInTheDocument()
  })

  it('can add selected context directly without reopening the legacy confirmation popup', async () => {
    const onConfirmQuotedContext = vi.fn()
    const quotedContext = { html: '<p>Direct context</p>', text: 'Direct context' }

    render(
      <ChatInterface
        {...defaultProps}
        quotedContext={quotedContext}
        quotedContextVersion={2}
        autoConfirmQuotedContext
        onConfirmQuotedContext={onConfirmQuotedContext}
      />,
    )

    await waitFor(() => {
      expect(screen.queryByTestId('quoted-context-popup')).not.toBeInTheDocument()
      expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Direct context')
      expect(onConfirmQuotedContext).toHaveBeenCalledTimes(1)
    })
  })

  it('moves focus to the chat input when the reader adds selected context', async () => {
    const quotedContext = { html: '<p>Focus context</p>', text: 'Focus context' }

    const view = render(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quotedContext}
        quotedContextVersion={1}
        autoConfirmQuotedContext
      />,
    )

    await waitFor(() => expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Focus context'))
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    expect(input).toBe(document.activeElement)

    input.blur()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" quotedContext={null} />)
    view.rerender(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quotedContext}
        quotedContextVersion={1}
        autoConfirmQuotedContext
      />,
    )
    await waitFor(() => expect(input).toBe(document.activeElement))
  })

  it('joins an added quote to the loaded conversation draft while keeping its text', async () => {
    const quotedContext = { html: '<p>Added quote</p>', text: 'Added quote' }
    let releaseSession: () => void = () => undefined
    const sessionLoad = new Promise((resolve) => {
      releaseSession = () => resolve(sessionDetail('s1'))
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([sessionSummary('s1')])
    ;(getSession as Mock).mockImplementation(() => sessionLoad)
    writeDraft('conversation/s1', 'existing draft')

    render(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quotedContext}
        quotedContextVersion={1}
        autoConfirmQuotedContext
      />,
    )
    await waitFor(() => expect(getSession).toHaveBeenCalledWith('s1'))
    await act(async () => releaseSession())

    await waitFor(() => expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Added quote'))
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('existing draft')
    expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument()
    expect(readUnsent('conversation/s1')).toHaveLength(0)
  })

  it('adds an auto-confirmed selection to a detached conversation and sends it', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const quotedContext = { html: '<p>Detached selection</p>', text: 'Detached selection' }
    ;(getSessionsForNote as Mock).mockResolvedValue([])
    ;(getSession as Mock).mockResolvedValue(sessionDetail('conv-detached', 'other-note'))

    const view = render(
      <ChatInterface {...defaultProps} noteId="note-a" openSession={{ sessionId: 'conv-detached', nonce: 1 }} />,
    )
    await screen.findByText('old question')
    view.rerender(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quotedContext}
        quotedContextVersion={1}
        autoConfirmQuotedContext
        openSession={{ sessionId: 'conv-detached', nonce: 1 }}
      />,
    )
    await waitFor(() =>
      expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Detached selection'),
    )
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'follow up')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'follow up', quotedText: 'Detached selection' })
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  it('keeps a plain selection out of a detached conversation without a popup', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const quotedContext = { html: '<p>Detached selection</p>', text: 'Detached selection' }
    ;(getSessionsForNote as Mock).mockResolvedValue([])
    ;(getSession as Mock).mockResolvedValue(sessionDetail('conv-detached', 'other-note'))

    render(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quotedContext}
        quotedContextVersion={1}
        openSession={{ sessionId: 'conv-detached', nonce: 1 }}
      />,
    )

    await screen.findByText('old question')
    expect(screen.queryByTestId('quoted-context-popup')).not.toBeInTheDocument()
    expect(screen.getByTestId('quoted-context-badge')).not.toHaveTextContent('Detached selection')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'follow up')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage?.quotedText).toBeUndefined()
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  it('shows a new selected context even after a previous context was confirmed', async () => {
    const firstContext = {
      html: '<p>First</p>',
      text: 'First',
    }
    const nextContext = {
      html: '<p>Second</p>',
      text: 'Second',
    }

    const { rerender } = render(<ChatInterface {...defaultProps} quotedContext={firstContext} />)
    fireEvent.click(screen.getByTestId('confirm-quote'))

    rerender(<ChatInterface {...defaultProps} quotedContext={nextContext} />)

    await waitFor(() => {
      expect(screen.getByTestId('quoted-context-popup')).toBeInTheDocument()
      expect(screen.getByText('Second')).toBeInTheDocument()
    })
  })

  it('reopens the popup for the same selected text after the parent clears confirmed selection state', async () => {
    const quotedContext = {
      html: '<p>Same paragraph</p>',
      text: 'Same paragraph',
    }
    let currentContext: typeof quotedContext | null = quotedContext
    let currentVersion = 1

    const { rerender } = render(
      <ChatInterface
        {...defaultProps}
        quotedContext={currentContext}
        quotedContextVersion={currentVersion}
        onConfirmQuotedContext={() => {
          currentContext = null
        }}
      />,
    )
    fireEvent.click(screen.getByTestId('confirm-quote'))
    rerender(<ChatInterface {...defaultProps} quotedContext={currentContext} quotedContextVersion={currentVersion} />)
    expect(screen.queryByTestId('quoted-context-popup')).not.toBeInTheDocument()

    currentContext = quotedContext
    currentVersion = 2
    rerender(<ChatInterface {...defaultProps} quotedContext={currentContext} quotedContextVersion={currentVersion} />)

    await waitFor(() => {
      expect(screen.getByTestId('quoted-context-popup')).toBeInTheDocument()
    })
  })

  it('allows editing confirmed context in place', () => {
    const quotedContext = {
      html: '<p>Confirmed draft</p>',
      text: 'Confirmed draft',
    }

    render(<ChatInterface {...defaultProps} quotedContext={quotedContext} />)
    fireEvent.click(screen.getByTestId('confirm-quote'))
    fireEvent.click(screen.getByTestId('edit-confirmed-quote'))

    expect(screen.getByText('Confirmed edit')).toBeInTheDocument()
  })

  it('lets callers update the selected context before confirming', () => {
    const onUpdateQuotedContext = vi.fn()
    const quotedContext = {
      html: '<p>Draft</p>',
      text: 'Draft',
    }

    render(
      <ChatInterface {...defaultProps} quotedContext={quotedContext} onUpdateQuotedContext={onUpdateQuotedContext} />,
    )

    fireEvent.click(screen.getByTestId('edit-quote'))

    expect(onUpdateQuotedContext).toHaveBeenCalledWith({ html: '<p>Edited</p>', text: 'Edited' })
  })

  it('includes quoted text in message when sending with confirmed context', async () => {
    const user = userEvent.setup()
    const quotedContext = {
      html: '<p>Context</p>',
      text: 'Context',
    }

    render(<ChatInterface {...defaultProps} quotedContext={quotedContext} />)

    // Confirm context first
    fireEvent.click(screen.getByTestId('confirm-quote'))

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Question about context')

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)

      expect(requestAt().userMessage?.quotedText).toBe('Context')
    }
  })

  it('shows the confirmed quote while a new selection popup is open, sends it, and keeps it on dismiss', async () => {
    const user = userEvent.setup()
    const oldQuote = { html: '<p>Old quote</p>', text: 'Old quote' }
    const newQuote = { html: '<p>New selection</p>', text: 'New selection' }
    const view = render(<ChatInterface {...defaultProps} quotedContext={oldQuote} />)
    fireEvent.click(screen.getByTestId('confirm-quote'))
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Old quote')

    view.rerender(<ChatInterface {...defaultProps} quotedContext={newQuote} />)
    expect(screen.getByTestId('quoted-context-popup')).toBeInTheDocument()
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Old quote')
    await user.click(screen.getByTestId('dismiss-quote'))
    view.rerender(<ChatInterface {...defaultProps} quotedContext={null} />)
    expect(screen.queryByTestId('quoted-context-popup')).not.toBeInTheDocument()
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Old quote')

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'use the old quote')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(1))
    expect(requestAt().userMessage?.quotedText).toBe('Old quote')
  })
})

describe('ChatInterface - Token Balance Refresh', () => {
  const defaultProps = {
    selection: selection(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls refreshBalance after successfully sending a message', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Hello world')

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)

      await waitFor(() => {
        expect(mockRefreshBalance).toHaveBeenCalled()
      })
    }
  })

  it('calls refreshBalance even when message sending fails', async () => {
    const user = userEvent.setup()

    vi.mocked(startSessionTurn).mockRejectedValueOnce(new TypeError('Network error'))

    render(<ChatInterface {...defaultProps} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'Hello world')

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)

      await waitFor(() => {
        expect(mockRefreshBalance).toHaveBeenCalled()
      })
    }
  })

  it('does not call refreshBalance when message is empty', async () => {
    const user = userEvent.setup()

    render(<ChatInterface {...defaultProps} />)

    const buttons = screen.getAllByRole('button')
    const sendBtn = buttons.find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))

    if (sendBtn) {
      await user.click(sendBtn)
      expect(mockRefreshBalance).not.toHaveBeenCalled()
    }
  })
})

describe('ChatInterface - model catalog checks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockChatModels = []
  })

  it('sends the selected model with its own source and thinking effort', async () => {
    mockCatalogSources = [
      catalogSource('openai', ['gpt-4']),
      catalogSource('lab', [{ id: 'qwen3.8:27b', thinking_options: ['low', 'high'] }]),
    ]
    const user = userEvent.setup()

    render(<ChatInterface selection={selection('qwen3.8:27b', 'lab', 'high')} />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'hi')
    const sendBtn = screen.getAllByRole('button').find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))
    await user.click(sendBtn!)

    expect(requestAt()).toMatchObject({ model: 'qwen3.8:27b', provider: 'lab', thinking: 'high' })
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'lab')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')
  })

  it('blocks a deleted source even when another source offers the same model', async () => {
    mockCatalogSources = [catalogSource('openai', ['shared']), catalogSource('studio', ['shared'])]
    const user = userEvent.setup()
    render(<ChatInterface selection={selection('shared', 'removed')} />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'hello{Enter}')

    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('hello')
    expect(screen.getByRole('alert')).toHaveTextContent('Source removed · Choose another model.')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  })

  it('blocks a disabled source even when another source offers the same model', async () => {
    mockCatalogSources = [
      catalogSource('studio', ['shared']),
      catalogSource('off', ['shared'], { usable: false, code: 'endpoint_disabled', reason: 'Endpoint is disabled.' }),
    ]
    const user = userEvent.setup()
    render(<ChatInterface selection={selection('shared', 'off')} />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'hello{Enter}')

    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Source disabled · Choose another model.')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  })

  it('blocks a model whose source is unknown', async () => {
    const user = userEvent.setup()
    render(<ChatInterface selection={selection('custom', '')} />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'hello{Enter}')

    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('hello')
    expect(screen.getByRole('alert')).toHaveTextContent('Source unknown · Choose another model.')
  })

  it('allows typing while the model catalog loads and says why sending waits', async () => {
    mockCatalogStatus = 'loading'
    const user = userEvent.setup()
    render(<ChatInterface selection={selection()} />)
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'draft{Enter}')

    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(input).toHaveValue('draft')
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your message was not sent because your default model is still loading. Press Enter again when it finishes.',
    )
  })

  it('reports a failed model catalog and can retry it', async () => {
    mockCatalogStatus = 'failed'
    mockCatalogError = 'catalog offline'
    const user = userEvent.setup()
    render(<ChatInterface selection={selection()} />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'hello{Enter}')

    expect(startSessionTurn).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('catalog offline')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(mockCatalogRefresh).toHaveBeenCalledTimes(1)
  })
})

describe('ChatInterface - restored conversation selections', () => {
  function summary(id: string) {
    return { id, noteId: 'note-a', title: `Chat ${id}`, messageCount: 2, createdAt: 1, updatedAt: 2 }
  }

  function storedSession(id: string, extra: Record<string, unknown> = {}) {
    return {
      ...summary(id),
      messages: [
        { id: `${id}-q`, role: 'user', content: `question of ${id}`, timestamp: new Date() },
        { id: `${id}-a`, role: 'assistant', content: `answer of ${id}`, timestamp: new Date() },
      ],
      ...extra,
    }
  }

  async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.type(screen.getByPlaceholderText('Ask anything...'), text)
    await user.keyboard('{Enter}')
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mockChatModels = []
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  it('restores a conversation from the second source with its thinking effort and sends with both', async () => {
    mockCatalogSources = [
      catalogSource('openai', ['gpt-4', 'gpt-5']),
      catalogSource('lab', [{ id: 'qwen3.8:27b', thinking_options: ['low', 'high'] }]),
    ]
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', { model: 'qwen3.8:27b', provider: 'lab', thinking: 'high' }),
    )
    const user = userEvent.setup()
    render(<SelectionHost initial={{ model: 'gpt-4', provider: 'openai', thinking: '' }} noteId="note-a" />)

    await screen.findByText('answer of s1')
    expect(screen.getByTestId('selected-model')).toHaveTextContent('qwen3.8:27b')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'lab')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')

    await ask(user, 'follow up')

    expect(requestAt()).toMatchObject({
      model: 'qwen3.8:27b',
      provider: 'lab',
      thinking: 'high',
      userMessage: { content: 'follow up' },
    })
  })

  it('blocks a conversation whose source was deleted and saves the replacement with three fields', async () => {
    mockCatalogSources = [
      catalogSource('openai', ['gpt-4', { id: 'gpt-5', thinking_options: ['high'] }]),
    ]
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', { model: 'retired-model', provider: 'gone', thinking: 'high' }),
    )
    const user = userEvent.setup()
    render(<SelectionHost initial={{ model: 'gpt-4', provider: 'openai', thinking: '' }} noteId="note-a" />)

    await screen.findByText('answer of s1')
    expect(screen.getByRole('alert')).toHaveTextContent('Source removed · Choose another model.')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'retry')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

    await user.click(screen.getByTestId('pick-model'))

    expect(setSessionModel).toHaveBeenCalledWith('s1', 'gpt-5', 'openai', 'high')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    expect(requestAt()).toMatchObject({
      model: 'gpt-5',
      provider: 'openai',
      thinking: 'high',
      userMessage: { content: 'retry' },
    })
  })

  it('restores a conversation with a model but no source and blocks sending until it is replaced', async () => {
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession('s1', { model: 'gpt-4', provider: null, thinking: null }))
    const user = userEvent.setup()
    render(<SelectionHost initial={{ model: 'gpt-4', provider: 'openai', thinking: '' }} noteId="note-a" />)

    await screen.findByText('answer of s1')
    expect(screen.getByTestId('selected-model')).toHaveTextContent('gpt-4')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', '')
    expect(screen.getByRole('alert')).toHaveTextContent('Source unknown · Choose another model.')

    await ask(user, 'blocked')
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('blocked')
  })
})

describe('ChatInterface - stream lifecycle', () => {
  const defaultProps = {
    selection: selection(),
  }

  function sessionFor(noteId: string) {
    return {
      id: `session-${noteId}`,
      noteId,
      title: 'New Chat',
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  }

  function pendingStream() {
    const streams = controlledStreams()
    return {
      get signal() {
        return streams[0].signal
      },
      emit: (event: Partial<TurnSnapshot>) => streams[0].emit(event),
      finish: () => streams[0].finish(),
    }
  }

  async function sendFrom(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.type(screen.getByPlaceholderText('Ask anything...'), text)
    const sendBtn = screen.getAllByRole('button').find((btn) => btn.querySelector('[data-testid="arrow-up-icon"]'))
    await user.click(sendBtn!)
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ;(getSessionsForNote as Mock).mockImplementation(async (noteId: string) => [sessionFor(noteId)])
    ;(getSession as Mock).mockImplementation(async (id: string) => sessionFor(id.replace('session-', '')))
  })

  afterEach(() => {
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  it('aborts the running stream when the note changes and keeps its late reply out of the new note', async () => {
    const user = userEvent.setup()
    const stream = pendingStream()
    const { rerender } = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await sendFrom(user, 'question')

    rerender(<ChatInterface {...defaultProps} noteId="note-b" />)

    expect(stream.signal?.aborted).toBe(true)
    await act(async () => {
      stream.emit({ content: 'late reply' })
      stream.finish()
    })
    expect(screen.queryByText('late reply')).not.toBeInTheDocument()
    expect(stopTurn).not.toHaveBeenCalled()
    expect(screen.queryByTestId('streaming-indicator')).not.toBeInTheDocument()
  })

  it('draws a question tick and a jump target for every question the user asks', async () => {
    const user = userEvent.setup()
    const first = pendingStream()
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await sendFrom(user, 'first question')
    await act(async () => {
      first.emit({ content: 'first answer' })
      first.finish()
    })
    expect(screen.queryByTestId('question-tick')).not.toBeInTheDocument()

    pendingStream()
    await sendFrom(user, 'second question')

    await waitFor(() => expect(screen.getAllByTestId('question-tick')).toHaveLength(2))
    const targets = Array.from(document.querySelectorAll('[data-question-id]'))
    expect(targets).toHaveLength(2)
    expect(targets.map((target) => target.textContent)).toEqual(['first question', 'second question'])
  })

  it('aborts the running stream on unmount', async () => {
    const user = userEvent.setup()
    const stream = pendingStream()
    const { unmount } = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await sendFrom(user, 'question')

    unmount()

    expect(stream.signal?.aborted).toBe(true)
  })

  it('saves the finished reply into the session it was asked in, exactly once under StrictMode', async () => {
    const user = userEvent.setup()
    const stream = pendingStream()
    render(
      <StrictMode>
        <ChatInterface {...defaultProps} noteId="note-a" />
      </StrictMode>,
    )
    await sendFrom(user, 'question')

    await act(async () => {
      stream.emit({ content: 'final answer' })
      stream.finish()
    })

    expect(screen.getAllByText('final answer')).toHaveLength(1)
    expect(startSessionTurn).toHaveBeenCalledTimes(1)
    expect(startSessionTurn).toHaveBeenCalledWith(
      'session-note-a',
      expect.objectContaining({ model: 'gpt-4' }),
      expect.any(AbortSignal),
    )
    expect(followTurn).toHaveBeenCalledTimes(1)
    expect(warmAgent).toHaveBeenCalledTimes(1)
    expect(appendTurn).not.toHaveBeenCalled()
  })
})

describe('ChatInterface - message operations', () => {
  const defaultProps = {
    selection: selection(),
  }

  function emptySession(noteId: string) {
    return {
      id: `session-${noteId}`,
      noteId,
      title: 'New Chat',
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  }

  async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.type(screen.getByPlaceholderText('Ask anything...'), text)
    await user.keyboard('{Enter}')
  }

  /** Renders the panel and waits until its note's history has loaded. */
  async function renderChat(props: Partial<React.ComponentProps<typeof ChatInterface>> = {}) {
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" {...props} />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-note-a'))
    return view
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetLegacyDraftMigration()
    ;(getSessionsForNote as Mock).mockImplementation(async (noteId: string) => [emptySession(noteId)])
    ;(getSession as Mock).mockImplementation(async (id: string) => emptySession(id.replace('session-', '')))
  })

  afterEach(() => {
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  it('stops the reply on request, keeps the partial text marked as stopped and saves it', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    await renderChat()
    await ask(user, 'explain entropy')
    await waitFor(() => expect(streams).toHaveLength(1))
    act(() => streams[0].emit({ content: 'Entropy is' }))

    vi.mocked(stopTurn).mockRejectedValueOnce(new TypeError('offline'))
    await user.click(screen.getByRole('button', { name: 'Stop generating' }))
    expect(await screen.findByText(/Could not stop this reply/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Stop generating' }))

    expect(stopTurn).toHaveBeenCalledTimes(2)
    expect(stopTurn).toHaveBeenCalledWith(requestAt().turnId)
    expect(streams[0].signal.aborted).toBe(false)
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeVisible()
    await act(async () => streams[0].finish({ status: 'stopped' }))
    expect(screen.getByText('Entropy is')).toBeInTheDocument()
    expect(screen.getByTestId('status-stopped')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(requestAt(1)).toMatchObject({ parentId: requestAt().userMessage?.id, replaceFrom: requestAt().turnId })
    expect(requestAt(1).turnId).not.toBe(requestAt().turnId)
  })

  it('keeps a failed turn, offers Retry and replaces only the failed reply when the retry succeeds', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    await renderChat()
    await ask(user, 'explain entropy')
    await waitFor(() => expect(streams).toHaveLength(1))
    act(() => streams[0].emit({ content: 'Entropy is' }))
    await act(async () => streams[0].fail(new Error('Proxy error: 503')))

    expect(screen.getByTestId('status-failed')).toHaveTextContent('Proxy error: 503')
    expect(screen.getByText('Entropy is')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(streams).toHaveLength(2))
    expect(requestAt(1)).toMatchObject({ parentId: requestAt().userMessage?.id, replaceFrom: requestAt().turnId })
    expect(requestAt(1).turnId).not.toBe(requestAt().turnId)
    expect(requestAt(1).userMessage).toBeUndefined()
    await act(async () => {
      streams[1].emit({ content: 'Entropy measures disorder.' })
      streams[1].finish()
    })

    expect(screen.getAllByTestId('message-user')).toHaveLength(1)
    expect(screen.queryByTestId('status-failed')).not.toBeInTheDocument()
    expect(screen.getByText('Entropy measures disorder.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('retries only the failed reply and keeps the successful sibling branch reachable', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const session = {
      id: 's1',
      noteId: 'note-a',
      title: 'Chat s1',
      model: 'gpt-4',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date(), parentId: null },
        { id: 'a1', role: 'assistant', content: 'first answer', timestamp: new Date(), parentId: 'q1' },
        {
          id: 'a2',
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          parentId: 'q1',
          status: 'failed',
          error: 'Proxy error: 503',
        },
      ],
    }
    ;(getSessionsForNote as Mock).mockImplementation(async () => [session])
    ;(getSession as Mock).mockImplementation(async () => session)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('Proxy error: 503')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt()).toMatchObject({ parentId: 'q1', replaceFrom: 'a2' })

    await act(async () => {
      streams[0].emit({ content: 'retried answer' })
      streams[0].finish()
    })

    await waitFor(() => expect(screen.getByText('retried answer')).toBeInTheDocument())
    expect(screen.getAllByTestId('message-user')).toHaveLength(1)
    expect(screen.queryByText('Proxy error: 503')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('2/2')
    expect(requestAt().userMessage).toBeUndefined()

    await user.click(screen.getAllByRole('button', { name: 'Previous branch' })[0])
    expect(screen.getByText('first answer')).toBeInTheDocument()
    expect(screen.queryByText('retried answer')).not.toBeInTheDocument()
    expect(screen.queryByText('Proxy error: 503')).not.toBeInTheDocument()
  })

  it('keeps an insufficient-token turn with a Retry next to the purchase button', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    await renderChat()
    await ask(user, 'question')
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => streams[0].finish({ status: 'failed', errorKind: 'insufficient_tokens', clientError: true }))

    expect(screen.getByText('Insufficient tokens to send a message.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'insufficient_balance_get_tokens' }))
    expect(mockNavigate).toHaveBeenCalledWith('/tokens')
  })

  it('offers Retry on the last turn only', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    await renderChat()
    await ask(user, 'first')
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => streams[0].fail(new Error('boom')))
    await ask(user, 'second')
    await waitFor(() => expect(streams).toHaveLength(2))
    await act(async () => streams[1].fail(new Error('boom again')))

    expect(screen.getByText('boom')).toBeInTheDocument()
    expect(screen.getByText('boom again')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
  })

  it('keeps the unsent draft per conversation and clears it once sent', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const { rerender } = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-note-a'))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'half a thought')

    rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-note-b'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue(''))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'other note')

    rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-note-a'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('half a thought'))

    await user.keyboard('{Enter}')
    await waitFor(() => expect(streams).toHaveLength(1))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue(''))
    rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-note-b'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('other note'))
    rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-note-a'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue(''))
  })

  it('moves an old composite draft into the opened conversation slot even without stored sessions', async () => {
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'upgraded draft')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({ 'lecture-Old title.md': 'lecture' })

    render(<ChatInterface {...defaultProps} noteId="lecture" />)

    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('upgraded draft'))
    expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-lecture')).toBe('upgraded draft')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBeNull()
  })

  it('shows the stable draft when both draft keys exist and keeps the old key', async () => {
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'old draft')
    localStorage.setItem('swl_chat_draft:lecture', 'stable draft')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({ 'lecture-Old title.md': 'lecture' })

    render(<ChatInterface {...defaultProps} noteId="lecture" />)

    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('stable draft'))
    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalled())
    await act(async () => {
      await Promise.resolve()
    })
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-lecture')).toBe('stable draft')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBe('old draft')
  })

  it('keeps an old composite draft when the inventory cannot be loaded', async () => {
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'old draft')
    ;(apiService.listChatNoteIds as Mock).mockRejectedValueOnce(new Error('offline'))

    render(<ChatInterface {...defaultProps} noteId="lecture" />)

    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalled())
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not restore earlier chat drafts.')
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBe('old draft')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()
  })

  it('keeps text typed in the conversation slot while the old draft migration is loading', async () => {
    const user = userEvent.setup()
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'old draft')
    let resolveNotes: (notes: Record<string, string>) => void = () => undefined
    ;(apiService.listChatNoteIds as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNotes = resolve
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="lecture" />)
    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-lecture'))

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'typed now')
    await act(async () => {
      resolveNotes({ 'lecture-Old title.md': 'lecture' })
      await Promise.resolve()
    })

    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('typed now')
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-lecture')).toBe('typed now')
    await waitFor(() => expect(localStorage.getItem('swl_chat_draft:lecture')).toBe('old draft'))
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBeNull()
  })

  it('keeps a cleared draft cleared when an old draft migration finishes and the panel reloads', async () => {
    const user = userEvent.setup()
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'old draft')
    let resolveNotes: (notes: Record<string, string>) => void = () => undefined
    ;(apiService.listChatNoteIds as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNotes = resolve
        }),
    )
    const view = render(<ChatInterface {...defaultProps} noteId="lecture" />)
    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-lecture'))

    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'replacement')
    await user.clear(input)
    await act(async () => {
      resolveNotes({ 'lecture-Old title.md': 'lecture' })
      await Promise.resolve()
    })

    expect(input).toHaveValue('')
    await waitFor(() =>
      expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-lecture')).toBe(''),
    )
    await waitFor(() => expect(localStorage.getItem('swl_chat_draft:lecture')).toBe('old draft'))
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBeNull()

    view.unmount()
    resetLegacyDraftMigration()
    render(<ChatInterface {...defaultProps} noteId="lecture" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-lecture'))
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')
  })

  it('keeps a PaperReader draft when a note shares its prefix', async () => {
    const paperDraft = 'swl_chat_draft:welcome-b1bf35aa1963-note.md'
    localStorage.setItem(paperDraft, 'paper draft')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({
      'welcome-b1bf35aa1963-note.md': 'paper/welcome-b1bf35aa1963',
    })

    render(<ChatInterface {...defaultProps} noteId="paper/welcome-b1bf35aa1963" />)

    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('paper draft'))
    expect(localStorage.getItem(paperDraft)).toBeNull()
    expect(localStorage.getItem('swl_chat_draft_v3:paper/welcome-b1bf35aa1963')).toBeNull()
    expect(
      localStorage.getItem('swl_chat_draft_v3:conversation/session-paper/welcome-b1bf35aa1963'),
    ).toBe('paper draft')
  })

  it('keeps a legacy draft when a trashed note shares its prefix with the visible note', async () => {
    localStorage.setItem('swl_chat_draft:old-extra-note.md', 'trashed neighbor draft')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({ 'old-extra-note.md': null })

    render(<ChatInterface {...defaultProps} noteId="old" />)

    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })
    expect(localStorage.getItem('swl_chat_draft:old-extra-note.md')).toBe('trashed neighbor draft')
    expect(localStorage.getItem('swl_chat_draft:old')).toBeNull()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')
  })

  it('reports a failed draft copy and keeps the only copy at its original key', async () => {
    const old = 'swl_chat_draft:week-one-' + '长标题笔记'.repeat(11) + '.md'
    localStorage.setItem(old, 'first question')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({ [old.slice('swl_chat_draft:'.length)]: 'week-one' })
    const setItem = Storage.prototype.setItem
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === 'swl_chat_draft:week-one') throw new DOMException('full', 'QuotaExceededError')
      setItem.call(this, key, value)
    })
    try {
      render(<ChatInterface {...defaultProps} noteId="week-one" />)
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not restore earlier chat drafts.')
      const input = screen.getByPlaceholderText('Ask anything...')
      fireEvent.change(input, { target: { value: 'new input' } })
      expect(input).toHaveValue('new input')
      await waitFor(() =>
        expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-week-one')).toBe('new input'),
      )
      expect(screen.queryByText(/Could not save this draft/)).not.toBeInTheDocument()
      expect(localStorage.getItem(old)).toBe('first question')
      expect(localStorage.getItem('swl_chat_draft:week-one')).toBeNull()
    } finally {
      write.mockRestore()
    }
  })

  it('protects the note input while a detached conversation is being selected', async () => {
    localStorage.setItem('swl_chat_draft:week-one', 'original')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    ;(getSession as Mock).mockImplementationOnce(async () => {
      await gate
      return { ...emptySession(''), id: 'detached' }
    })
    render(<ChatInterface {...defaultProps} noteId="week-one" openSession={{ sessionId: 'detached', nonce: 1 }} />)
    await waitFor(() => expect(getSession).toHaveBeenCalledWith('detached'))
    const input = screen.getByPlaceholderText('Ask anything...')
    expect(input).toHaveAttribute('readonly')
    expect(input).toHaveValue('')
    fireEvent.change(input, { target: { value: 'during switch' } })
    await act(async () => release())
    await waitFor(() => expect(input).not.toHaveAttribute('readonly'))
    expect(input).toHaveValue('')
    fireEvent.change(input, { target: { value: 'for detached' } })
    expect(localStorage.getItem('swl_chat_draft:week-one')).toBe('original')
  })

  it('isolates and restores a new input when an unresolved legacy key equals the selected task', async () => {
    const task = 'lecture-original.md'
    const old = 'swl_chat_draft:' + task
    localStorage.setItem(old, 'original draft')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({ [task]: null })
    const panel = <ChatInterface {...defaultProps} noteId={task} />
    const view = render(panel)
    const input = screen.getByPlaceholderText('Ask anything...')
    expect(input).toHaveValue('')
    await waitFor(() => expect(localStorage.getItem('swl_chat_note_conflict:' + task)).toBe('1'))
    await waitFor(() =>
      expect(screen.getByTestId('active-session')).toHaveTextContent('session-lecture-original.md'),
    )
    fireEvent.change(input, { target: { value: 'new input' } })
    view.unmount()
    resetLegacyDraftMigration()
    render(panel)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-lecture-original.md'))
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('new input')
    expect(localStorage.getItem(old)).toBe('original draft')
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-lecture-original.md')).toBe('new input')
    expect(apiService.listChatNoteIds).toHaveBeenCalledTimes(1)
  })

  it('scans note candidates once across paper note switches', async () => {
    localStorage.setItem('swl_chat_draft:old-extra-note.md', 'neighbor draft')
    localStorage.setItem('swl_chat_draft:paper-1-note.md', 'paper draft')
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({
      'old-extra-note.md': null,
      'paper-1-note.md': 'paper/paper-1',
    })

    const view = render(<ChatInterface {...defaultProps} noteId="paper/paper-1" />)
    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('paper draft'))
    expect(localStorage.getItem('swl_chat_draft:paper-1-note.md')).toBeNull()
    expect(
      localStorage.getItem('swl_chat_draft_v3:conversation/session-paper/paper-1'),
    ).toBe('paper draft')

    for (const noteId of ['paper/paper-2', 'paper/paper-3', 'paper/paper-4']) {
      view.rerender(<ChatInterface {...defaultProps} noteId={noteId} />)
      await waitFor(() =>
        expect(screen.getByTestId('active-session')).toHaveTextContent(`session-${noteId}`),
      )
      await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue(''))
    }
    expect(apiService.listChatNoteIds).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('swl_chat_draft:old-extra-note.md')).toBe('neighbor draft')
  })

  it('retries a failed draft migration when the note changes and restores the moved draft', async () => {
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'old draft')
    ;(apiService.listChatNoteIds as Mock).mockRejectedValueOnce(new Error('offline'))

    const view = render(<ChatInterface {...defaultProps} noteId="lecture" />)
    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBe('old draft')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()
    ;(apiService.listChatNoteIds as Mock).mockResolvedValueOnce({ 'lecture-Old title.md': 'lecture' })
    view.rerender(<ChatInterface {...defaultProps} noteId="other" />)
    await waitFor(() => expect(apiService.listChatNoteIds).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(localStorage.getItem('swl_chat_draft:lecture')).toBe('old draft'))
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBeNull()

    view.rerender(<ChatInterface {...defaultProps} noteId="lecture" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('session-lecture'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('old draft'))
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/session-lecture')).toBe('old draft')
  })

  it('shows a jump-to-latest button while scrolled up and returns to the newest message', async () => {
    const user = userEvent.setup()
    await renderChat()
    await ask(user, 'First question')
    const area = (await screen.findByTestId('message-assistant')).parentElement
    if (!area) throw new Error('Missing message list')
    Object.defineProperty(area, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(area, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(area, 'scrollTop', { configurable: true, writable: true, value: 100 })
    expect(screen.queryByRole('button', { name: 'Scroll to latest' })).not.toBeInTheDocument()

    fireEvent.scroll(area)
    await user.click(screen.getByRole('button', { name: 'Scroll to latest' }))

    expect(area.scrollTop).toBe(1000)
    expect(screen.queryByRole('button', { name: 'Scroll to latest' })).not.toBeInTheDocument()
  })
})

describe('ChatInterface - server-side history', () => {
  const chatModels = [
    { id: 'gpt-4', name: 'GPT-4', endpoint_id: 'lab' },
    { id: 'gpt-5', name: 'GPT-5', endpoint_id: 'lab' },
  ]
  const defaultProps = {
    selection: selection(),
  }

  function summary(id: string, extra: Record<string, unknown> = {}) {
    return { id, noteId: 'note-a', title: `Chat ${id}`, messageCount: 2, createdAt: 1, updatedAt: 2, ...extra }
  }

  function storedSession(id: string, extra: Record<string, unknown> = {}) {
    return {
      ...summary(id),
      messages: [
        { id: `${id}-q`, role: 'user', content: `question of ${id}`, timestamp: new Date() },
        { id: `${id}-a`, role: 'assistant', content: `answer of ${id}`, timestamp: new Date() },
      ],
      ...extra,
    }
  }

  async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.type(screen.getByPlaceholderText('Ask anything...'), text)
    await user.keyboard('{Enter}')
  }

  async function answer(streams: ReturnType<typeof controlledStreams>, index: number, text: string, title?: string) {
    await waitFor(() => expect(streams).toHaveLength(index + 1))
    await act(async () => {
      streams[index].emit({ content: text })
      streams[index].finish({ meta: { title } })
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mockChatModels = chatModels
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  afterEach(() => {
    mockChatModels = []
    ;(getSessionsForNote as Mock).mockImplementation(async () => [])
    ;(getSession as Mock).mockImplementation(async () => null)
  })

  it('creates once and sends the next question under the settled reply id', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
    expect(startSessionTurn).not.toHaveBeenCalled()
    await ask(user, 'what is entropy?')
    const [id, first] = vi.mocked(startSessionTurn).mock.calls[0]
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(first).toMatchObject({
      create: { title: 'what is entropy?', noteId: 'note-a' },
      model: 'gpt-4',
      userMessage: { content: 'what is entropy?', parentId: null },
    })
    expect(first.turnId).not.toBe(first.userMessage?.id)
    expect(screen.getByTestId('active-session')).toHaveTextContent(id)
    ;(getSessionsForNote as Mock).mockResolvedValue([summary(id, { title: 'Server title' })])
    await answer(streams, 0, 'A measure of disorder.', 'Server title')
    expect(await screen.findByText('Server title')).toBeVisible()
    await ask(user, 'next')
    expect(vi.mocked(startSessionTurn).mock.calls[1][0]).toBe(id)
    expect(requestAt(1).create).toBeUndefined()
    expect(requestAt(1).userMessage?.parentId).toBe(first.turnId)
    await answer(streams, 1, 'second')
    expect(createSession).not.toHaveBeenCalled()
    expect(appendTurn).not.toHaveBeenCalled()
  })

  it('waits for the finished turn to be saved before export, note save and feedback', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const createObjectURL = vi.fn(() => 'blob:chat-export')
    const revokeObjectURL = vi.fn()
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id))
    try {
      render(<ChatInterface {...defaultProps} noteId="note-a" />)
      await screen.findByText('answer of s1')

      await ask(user, 'follow-up')
      expect(screen.queryByTestId('export-markdown')).toBeNull()
      expect(screen.queryByTestId('save-as-note')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Like this answer' })).toBeNull()
      await answer(streams, 0, 'saved answer')
      const assistantId = requestAt().turnId

      await user.click(screen.getByTestId('export-markdown'))
      await user.click(screen.getByTestId('save-as-note'))
      await user.click(screen.getAllByRole('button', { name: 'Like this answer' }).at(-1)!)

      await waitFor(() => expect(exportConversation).toHaveBeenCalledWith('s1', assistantId))
      await waitFor(() => expect(saveConversationAsNote).toHaveBeenCalledWith('s1', assistantId))
      await waitFor(() => expect(setMessageFeedback).toHaveBeenCalledWith('s1', assistantId, 'up', undefined))
    } finally {
      click.mockRestore()
      if (originalCreate) Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreate })
      else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
      if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevoke })
      else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    }
  })

  it.each(['success', 'error'])('applies a late import %s without replacing an explicit selection', async (outcome) => {
    let finish!: () => void
    ;(importLegacySessions as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () => (outcome === 'success' ? resolve(0) : reject(new Error('offline')))
        }),
    )
    ;(getSessionsForNote as Mock)
      .mockResolvedValueOnce([summary('A')])
      .mockResolvedValueOnce(outcome === 'success' ? [summary('imported'), summary('A')] : [summary('A')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession('A'))
    render(<ChatInterface {...defaultProps} noteId="note-a" openSession={{ sessionId: 'A', nonce: 1 }} />)
    await screen.findByText('answer of A')
    await act(async () => finish())
    if (outcome === 'success') {
      expect(await screen.findByTestId('select-imported')).toBeInTheDocument()
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent('Earlier conversations are still in this browser.')
    }
    expect(screen.getByTestId('active-session')).toHaveTextContent('A')
    expect(getSession).toHaveBeenCalledTimes(1)
  })

  it('finishes a pending selection when the previous chat is deleted, ignoring its stale detail', async () => {
    localStorage.setItem('swl_chat_draft_v3:conversation/B', 'unfinished')
    let finish!: () => void
    ;(getSessionsForNote as Mock)
      .mockResolvedValueOnce([summary('A'), summary('B'), summary('C')])
      .mockResolvedValueOnce([summary('C'), summary('B')])
    ;(getSession as Mock)
      .mockResolvedValueOnce(storedSession('A'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(storedSession('B', { noteId: '' }))
          }),
      )
      .mockResolvedValueOnce(storedSession('B'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of A')
    fireEvent.click(screen.getByTestId('select-B'))
    const input = screen.getByPlaceholderText('Ask anything...')
    expect(input).toHaveAttribute('readonly')
    fireEvent.click(screen.getByTestId('delete-A'))
    await screen.findByText('answer of B')
    await act(async () => finish())
    expect(screen.getByTestId('active-session')).toHaveTextContent('B')
    expect(input).not.toHaveAttribute('readonly')
    expect(input).toHaveValue('unfinished')
    fireEvent.change(input, { target: { value: 'still editable' } })
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/B')).toBe('still editable')
  })

  it('shows an import retry alert while still listing saved conversations', async () => {
    ;(importLegacySessions as Mock).mockRejectedValueOnce(new Error('timeout'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Earlier conversations are still in this browser.')
    expect(getSessionsForNote).toHaveBeenCalledWith('note-a')
  })

  it('tells the user how many earlier conversations the account import rejected', async () => {
    ;(importLegacySessions as Mock).mockResolvedValueOnce(2)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    expect(
      await screen.findByText('{{count}} earlier conversations could not be moved to your account.'),
    ).toBeInTheDocument()
  })

  it('opens the most recent conversation of the note with its messages and restores its selection', async () => {
    const select = vi.fn()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s2'), summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) =>
      storedSession(id, { model: 'gpt-5', provider: 'studio', thinking: 'high' }),
    )
    render(
      <ChatInterface
        {...defaultProps}
        selection={selection('gpt-4', 'openai', '', select)}
        noteId="note-a"
      />,
    )

    expect(await screen.findByText('answer of s2')).toBeInTheDocument()

    expect(getSession).toHaveBeenCalledWith('s2')
    expect(screen.getByTestId('active-session')).toHaveTextContent('s2')
    expect(select).toHaveBeenCalledWith('gpt-5', 'studio', 'high')
  })

  it('restores a conversation model that is no longer in the catalog without changing it', async () => {
    const select = vi.fn()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id, { model: 'retired-model' }))
    render(
      <ChatInterface
        {...defaultProps}
        selection={selection('gpt-4', 'openai', '', select)}
        noteId="note-a"
      />,
    )

    await screen.findByText('answer of s1')

    expect(select).toHaveBeenCalledWith('retired-model', '', '')
  })

  it.each(['loading', 'failed'])('restores the saved selection while the model catalog is %s', async (status) => {
    mockCatalogStatus = status as 'loading' | 'failed'
    const select = vi.fn()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', { model: 'custom-model', provider: 'lab', thinking: 'low' }),
    )
    render(
      <ChatInterface
        {...defaultProps}
        selection={selection('gpt-4', 'openai', '', select)}
        noteId="note-a"
      />,
    )

    await screen.findByText('answer of s1')
    expect(select).toHaveBeenCalledWith('custom-model', 'lab', 'low')
  })

  it('offers edit, retry and regenerate only once a model is available', async () => {
    const session = storedSession('s1')
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue({
      ...session,
      model: null,
      messages: [session.messages[0], { ...session.messages[1], status: 'stopped', parentId: 's1-q' }],
    })
    const select = vi.fn()
    const props = { ...defaultProps, noteId: 'note-a' }
    const { rerender } = render(
      <ChatInterface {...props} selection={selection('', '', '', select)} />,
    )
    await screen.findByText('answer of s1')
    expect(select).toHaveBeenCalledWith('', '')
    for (const name of ['Edit', 'Retry', 'Regenerate']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }

    rerender(<ChatInterface {...props} selection={selection()} />)
    for (const name of ['Edit', 'Retry', 'Regenerate']) {
      expect(screen.getByRole('button', { name })).toBeEnabled()
    }
  })

  it('saves the model, source and thinking effort picked in a saved conversation', async () => {
    const user = userEvent.setup()
    const select = vi.fn()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id))
    render(
      <ChatInterface
        {...defaultProps}
        selection={selection('gpt-4', 'openai', '', select)}
        noteId="note-a"
      />,
    )
    await screen.findByText('answer of s1')

    await user.click(screen.getByTestId('pick-model'))

    expect(select).toHaveBeenLastCalledWith('gpt-5', 'openai', '')
    expect(setSessionModel).toHaveBeenCalledWith('s1', 'gpt-5', 'openai', '')
  })

  it('leaves a draft without a saved model change until its first turn', async () => {
    const user = userEvent.setup()
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(getSessionsForNote).toHaveBeenCalled())

    await user.click(screen.getByTestId('pick-model'))

    expect(setSessionModel).not.toHaveBeenCalled()
  })

  it('switches to another conversation of the note and back to a fresh draft', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s2'), summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s2')

    await user.click(screen.getByTestId('select-s1'))
    expect(await screen.findByText('answer of s1')).toBeInTheDocument()
    expect(screen.queryByText('answer of s2')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('new-chat'))
    expect(screen.getByTestId('active-session')).toHaveTextContent('draft')
    expect(screen.queryByText('answer of s1')).not.toBeInTheDocument()
    expect(screen.queryByTestId('message-assistant')).not.toBeInTheDocument()
    expect(createSession).not.toHaveBeenCalled()
  })

  it('renames a conversation on the server and reloads the list', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    const loads = (getSessionsForNote as Mock).mock.calls.length

    await user.click(screen.getByTestId('rename-s1'))

    expect(renameSession).toHaveBeenCalledWith('s1', 'Renamed')
    await waitFor(() => expect((getSessionsForNote as Mock).mock.calls.length).toBeGreaterThan(loads))
  })

  it('deleting the open conversation opens the next one, and deleting the last one leaves a draft', async () => {
    const user = userEvent.setup()
    let remaining = [summary('s2'), summary('s1')]
    ;(getSessionsForNote as Mock).mockImplementation(async () => remaining)
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id))
    ;(deleteSession as Mock).mockImplementation(async (id: string) => {
      remaining = remaining.filter((item) => item.id !== id)
    })
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s2')

    await user.click(screen.getByTestId('delete-s2'))
    expect(await screen.findByText('answer of s1')).toBeInTheDocument()
    expect(deleteSession).toHaveBeenCalledWith('s2')

    await user.click(screen.getByTestId('delete-s1'))
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('draft'))
    expect(screen.queryByText('answer of s1')).not.toBeInTheDocument()
  })

  it('keeps the conversation and explains the problem when a delete fails', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async (id: string) => storedSession(id))
    ;(deleteSession as Mock).mockRejectedValueOnce(new Error('server down'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')

    await user.click(screen.getByTestId('delete-s1'))

    expect((await screen.findByRole('alert')).textContent).toBe('Could not delete this conversation. server down')
    expect(screen.getByText('answer of s1')).toBeInTheDocument()
  })

  it('creates, lists and restores conversations for a long Chinese title note id', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const noteId = `chat-0123456789ab-${'长'.repeat(70)}.md`
    let created = false
    ;(getSessionsForNote as Mock).mockImplementation(async (requested: string) => {
      expect(requested).toBe(noteId)
      return created ? [summary('created-1', { noteId })] : []
    })
    ;(getSession as Mock).mockImplementation(async (id: string) =>
      id === 'created-1' ? storedSession('created-1', { noteId }) : null,
    )
    vi.mocked(startSessionTurn).mockImplementationOnce(async (id, request) => {
      created = true
      return accepted(id, request)
    })
    const view = render(<ChatInterface {...defaultProps} noteId={noteId} />)
    await waitFor(() => expect(getSessionsForNote).toHaveBeenCalledWith(noteId))
    expect(createSession).not.toHaveBeenCalled()

    await ask(user, 'hello')
    await answer(streams, 0, 'hi there')

    expect(requestAt().create?.noteId).toBe(noteId)
    view.unmount()

    render(<ChatInterface {...defaultProps} noteId={noteId} />)
    expect(await screen.findByText('answer of created-1')).toBeInTheDocument()
    expect(getSession).toHaveBeenCalledWith('created-1')
  })

  it('shows the history alert for a long Chinese title note id whose history request fails, and still lets the reader chat', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const noteId = `chat-0123456789ab-${'长'.repeat(70)}.md`
    ;(getSessionsForNote as Mock).mockRejectedValueOnce(
      new ApiError('Unprocessable Entity', 422, 'Unprocessable Entity'),
    )
    render(<ChatInterface {...defaultProps} noteId={noteId} />)

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not load chat history. Unprocessable Entity. Check the request and try again.',
    )
    expect(getSessionsForNote).toHaveBeenCalledWith(noteId)
    await ask(user, 'hello')
    await answer(streams, 0, 'hi there')

    expect(screen.getByText('hi there')).toBeInTheDocument()
    expect(requestAt().create?.noteId).toBe(noteId)
  })

  it.each([...errorCases, ['Database is resuming', '数据库正在恢复。请稍后重试。'], ['', '请稍后重试。']])(
    'shows the history failure and recovery once in Chinese for "%s"',
    async (message, expected) => {
      setTestLanguage('zh')
      ;(getSessionsForNote as Mock).mockRejectedValueOnce(new Error(message))
      render(<ChatInterface {...defaultProps} noteId="note-a" />)

      expect((await screen.findByRole('alert')).textContent).toBe(`无法加载对话记录。${expected}`)
    },
  )

  it.each([
    ['zh', '无法加载对话记录。请稍后重试。'],
    ['en', 'Could not load chat history. Try again in a moment.'],
  ] as const)('shows the 503 history detail once with a retry step in %s', async (language, expected) => {
    setTestLanguage(language)
    const response = new Response(JSON.stringify({ detail: 'Could not load chat history' }), { status: 503 })
    ;(getSessionsForNote as Mock).mockRejectedValueOnce(await toApiError(response))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    expect((await screen.findByRole('alert')).textContent).toBe(expected)
  })

  it('shows a draft and an alert when the history cannot be loaded, and still lets the reader chat', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    expect((await screen.findByRole('alert')).textContent).toBe('Could not load chat history. offline')
    await ask(user, 'hello')
    await answer(streams, 0, 'hi there')

    expect(screen.getByText('hi there')).toBeInTheDocument()
  })

  const activeTurn = {
    id: 'running-1',
    conversationId: 's1',
    parentId: 'q1',
    model: 'gpt-4',
    status: 'queued' as const,
  }
  const runningSession = () =>
    storedSession('s1', {
      activeTurn,
      messages: [{ id: 'q1', role: 'user', content: 'server question', timestamp: new Date(), parentId: null }],
    })

  it('replays a queued turn after reopening and resubscribes after a session switch', async () => {
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1'), summary('s2')])
    ;(getSession as Mock).mockImplementation(async (id: string) => (id === 's1' ? runningSession() : storedSession(id)))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    expect(await screen.findByTestId('typing-indicator')).toHaveTextContent('Waiting for other replies to finish…')
    act(() => streams[0].emit({ status: 'running', content: 'before closing' }))
    expect(screen.getByText('before closing')).toBeVisible()
    view.unmount()
    expect(streams[0].signal.aborted).toBe(true)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('server question')
    act(() => streams[1].emit({ content: 'replayed' }))
    expect(screen.getByText('replayed')).toBeVisible()
    fireEvent.click(screen.getByTestId('select-s2'))
    await screen.findByText('answer of s2')
    expect(streams[1].signal.aborted).toBe(true)
    fireEvent.click(screen.getByTestId('select-s1'))
    await screen.findByText('server question')
    expect(vi.mocked(followTurn).mock.calls.map(([id]) => id)).toEqual(['running-1', 'running-1', 'running-1'])
    await act(async () => streams[2].finish({ content: 'complete response' }))
    expect(screen.getByText('complete response')).toBeVisible()
    expect(stopTurn).not.toHaveBeenCalled()
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(trackChatMessageSent).not.toHaveBeenCalled()
  })

  /** Panels in one test reach each other the way tabs of one browser do. */
  function stubBroadcastChannel() {
    const peers = new Set<TestChannel>()
    class TestChannel {
      onmessage?: (event: { data: string }) => void
      constructor(readonly name: string) {
        peers.add(this)
      }
      postMessage(data: string) {
        for (const peer of peers) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data })
      }
      close() {
        peers.delete(this)
      }
    }
    vi.stubGlobal('BroadcastChannel', TestChannel)
    return peers
  }

  const firstExchange = () => [
    { id: 'q1', role: 'user', content: 'first question', parentId: null, timestamp: new Date() },
    { id: 'a1', role: 'assistant', content: 'first answer', parentId: 'q1', timestamp: new Date() },
  ]

  const editedExchange = () => [
    { id: 'q1b', role: 'user', content: 'edited question', parentId: null, timestamp: new Date() },
    { id: 'a1b', role: 'assistant', content: 'new answer', parentId: 'q1b', timestamp: new Date() },
  ]

  /** A panel that asked the first question itself holds an explicit choice of that branch. */
  async function askFirstQuestion() {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession('s1', { messages: [] }))
    vi.mocked(followTurn).mockResolvedValueOnce(settled({ content: 'first answer' }))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
    await ask(user, 'first question')
    await screen.findByText('first answer')
    const { turnId, userMessage } = requestAt()
    const reply = { id: turnId, role: 'assistant', content: 'first answer', parentId: userMessage?.id }
    const messages = [userMessage, { ...reply, timestamp: new Date() }]
    ;(getSession as Mock).mockResolvedValue(storedSession('s1', { messages }))
    return { view, messages }
  }

  it.each(['Edit', 'Regenerate'])('moves a second tab to the branch started by %s', async (action) => {
    stubBroadcastChannel()
    try {
      const { view: right, messages } = await askFirstQuestion()
      const left = render(<ChatInterface {...defaultProps} noteId="note-a" />)
      const first = within(left.container)
      const second = within(right.container)
      await first.findByText('first answer')
      const streams = controlledStreams()
      vi.mocked(startSessionTurn).mockImplementationOnce(async (id, request) => {
        const result = accepted(id, request)
        const added = request.userMessage ? [request.userMessage] : []
        ;(getSession as Mock).mockResolvedValue(
          storedSession('s1', { messages: [...messages, ...added], activeTurn: result.turn }),
        )
        return result
      })
      fireEvent.click(first.getByRole('button', { name: action }))
      if (action === 'Edit') {
        fireEvent.change(first.getByRole('textbox'), { target: { value: 'edited question' } })
        fireEvent.keyDown(first.getByRole('textbox'), { key: 'Enter' })
      }
      await waitFor(() => expect(streams).toHaveLength(2))
      act(() => streams.forEach((stream) => stream.emit({ content: 'live answer' })))
      expect(second.getByText('live answer')).toBeVisible()
      if (action === 'Edit') expect(second.getByText('edited question')).toBeVisible()
      await act(async () => streams.forEach((stream) => stream.finish({ content: 'new answer' })))
      expect(second.getByText('new answer')).toBeVisible()
      expect(second.queryByText('first answer')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('moves to a reply that finished before the conversation was read', async () => {
    const { messages } = await askFirstQuestion()
    ;(getSession as Mock).mockResolvedValue(storedSession('s1', { messages: [...messages, ...editedExchange()] }))
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.getByText('new answer')).toBeVisible()
    expect(screen.getByText('edited question')).toBeVisible()
  })

  it('keeps the chosen earlier branch when a reread brings the same messages', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', { messages: [...firstExchange(), ...editedExchange()] }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('new answer')
    await user.click(screen.getByRole('button', { name: 'Previous branch' }))
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(getSession).toHaveBeenCalledTimes(2)
    expect(screen.getByText('first answer')).toBeVisible()
  })

  it('sends from a page opened over plain HTTP with UUID ids', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    try {
      render(<ChatInterface {...defaultProps} noteId="note-a" />)
      await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
      await ask(user, 'hello')
      expect(startSessionTurn).toHaveBeenCalledTimes(1)
      const [conversationId, request] = vi.mocked(startSessionTurn).mock.calls[0]
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      for (const id of [conversationId, request.turnId, request.userMessage?.id]) expect(id).toMatch(uuid)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shares a submitted timeline with a second tab and leaves its draft intact', async () => {
    const peers = stubBroadcastChannel()
    try {
      const streams = controlledStreams()
      ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
      ;(getSession as Mock).mockResolvedValue(storedSession('s1'))
      const left = render(<ChatInterface {...defaultProps} noteId="note-a" />)
      const right = render(<ChatInterface {...defaultProps} noteId="note-a" />)
      const first = within(left.container)
      const second = within(right.container)
      await first.findByText('answer of s1')
      await second.findByText('answer of s1')
      fireEvent.change(second.getByRole('textbox'), { target: { value: 'next draft' } })
      vi.mocked(startSessionTurn).mockImplementationOnce(async (id, request) => {
        const result = accepted(id, request)
        ;(getSession as Mock).mockResolvedValue(
          storedSession('s1', {
            messages: [...storedSession('s1').messages, request.userMessage],
            activeTurn: result.turn,
          }),
        )
        return result
      })
      fireEvent.change(first.getByRole('textbox'), { target: { value: 'shared question' } })
      fireEvent.keyDown(first.getByRole('textbox'), { key: 'Enter' })
      await second.findByText('shared question')
      expect(vi.mocked(followTurn).mock.calls.map(([id]) => id)).toEqual([requestAt().turnId, requestAt().turnId])
      act(() => streams.forEach((stream) => stream.emit({ content: 'live answer' })))
      expect(first.getByText('live answer')).toBeVisible()
      expect(second.getByText('live answer')).toBeVisible()
      await act(async () =>
        streams.forEach((stream) =>
          stream.finish({
            content: 'final answer',
            usage: { prompt_tokens: 2, completion_tokens: 3, cost: 1 },
          }),
        ),
      )
      expect(second.getByText('final answer')).toBeVisible()
      expect(second.getByRole('textbox')).toHaveValue('next draft')
      expect(trackChatMessageSent).toHaveBeenCalledTimes(1)
      expect(trackTokenDeducted).toHaveBeenCalledTimes(1)
      left.unmount()
      right.unmount()
      expect(peers.size).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('refreshes an idle conversation on visibility and reconnect while preserving the branch, edit and scroll', async () => {
    const user = userEvent.setup()
    const session = storedSession('s1', {
      messages: [
        ...storedSession('s1').messages,
        { id: 'alt', role: 'assistant', content: 'alternative', parentId: 's1-q', timestamp: new Date() },
      ],
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(session)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await user.click(await screen.findByRole('button', { name: 'Previous branch' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByRole('textbox'), ' edited')
    const area = screen.getByTestId('message-assistant').parentElement as HTMLElement
    Object.defineProperties(area, { scrollHeight: { value: 1000 }, clientHeight: { value: 100 } })
    area.scrollTop = 90
    fireEvent.scroll(area)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(getSession).toHaveBeenCalledTimes(3)
    expect(screen.getByText('answer of s1')).toBeVisible()
    expect(screen.getByText('Editing message')).toBeVisible()
    expect(screen.getByRole('textbox')).toHaveValue('question of s1 edited')
    expect(area.scrollTop).toBe(90)
  })

  it('restores a conflicting question and its attachment and follows the accepted turn', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession('s1')).mockResolvedValueOnce(runningSession())
    vi.mocked(startSessionTurn).mockRejectedValueOnce(
      new TurnActiveError(new ApiError('Busy', 409, 'Conflict'), activeTurn),
    )
    const file = { id: 'file', name: 'notes.txt', kind: 'text', mime_type: 'text/plain', size: 1 }
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValueOnce(file)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    await user.upload(screen.getByTestId('chat-attachment-input'), new File(['x'], 'notes.txt', { type: 'text/plain' }))
    await ask(user, 'my question')
    expect(await screen.findByText('server question')).toBeVisible()
    expect(screen.getByRole('textbox')).toHaveValue('my question')
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('notes.txt')
    expect(followTurn).toHaveBeenCalledWith(activeTurn.id, expect.anything())
    await act(async () => streams[0].finish({ content: 'other answer' }))
    expect(screen.getByText('other answer')).toBeVisible()
    expect(screen.getByTestId('pending-attachment')).toBeVisible()
    expect(startSessionTurn).toHaveBeenCalledTimes(1)
  })

  it('resends the exact request after an offline timeout even when the model changes', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new DOMException('Turn submission timed out.', 'TimeoutError'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" quotedText="selected" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
    await ask(user, 'resume')
    const original = JSON.stringify(vi.mocked(startSessionTurn).mock.calls[0])
    expect(screen.getByText('resume')).toBeVisible()
    expect(followTurn).not.toHaveBeenCalled()
    view.rerender(<ChatInterface {...defaultProps} selection={selection('gpt-5')} noteId="note-a" />)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(JSON.stringify(vi.mocked(startSessionTurn).mock.calls[1])).toBe(original)
    expect(screen.getAllByText('resume')).toHaveLength(1)
    expect(screen.getByText('Answer')).toBeVisible()
    expect(trackChatMessageSent).toHaveBeenCalledWith({ model: 'gpt-4', has_quoted_context: true })
  })

  it('submits once for repeated clicks and stops as soon as submission completes', async () => {
    const streams = controlledStreams()
    let release!: () => void
    vi.mocked(startSessionTurn).mockImplementationOnce(
      (id, request) =>
        new Promise((resolve) => {
          release = () => resolve(accepted(id, request))
        }),
    )
    render(<ChatInterface {...defaultProps} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'once' } })
    const button = screen.getByRole('button', { name: 'Send message' })
    act(() => {
      button.click()
      button.click()
    })
    expect(startSessionTurn).toHaveBeenCalledTimes(1)
    expect(screen.getByText('once')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    expect(stopTurn).not.toHaveBeenCalled()
    await act(async () => release())
    expect(stopTurn).toHaveBeenCalledWith(requestAt().turnId)
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeVisible()
    await act(async () => streams[0].finish({ status: 'stopped', content: 'partial' }))
    expect(screen.getByTestId('status-stopped')).toBeVisible()
  })

  it('ignores an idle refresh overtaken by a submission and keeps the pending attachment on the server', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    let release!: () => void
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession('s1')).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(storedSession('s1'))
        }),
    )
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValueOnce({
      id: 'file',
      name: 'notes.txt',
      kind: 'text',
      mime_type: 'text/plain',
      size: 1,
    })
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    window.dispatchEvent(new Event('online'))
    await user.upload(screen.getByTestId('chat-attachment-input'), new File(['x'], 'notes.txt', { type: 'text/plain' }))
    await ask(user, 'new question')
    await act(async () => release())
    expect(screen.getByText('new question')).toBeVisible()
    window.dispatchEvent(new Event('online'))
    expect(getSession).toHaveBeenCalledTimes(2)
    view.unmount()
    expect(streams[0].signal.aborted).toBe(true)
    expect(apiService.deleteChatAttachment).not.toHaveBeenCalled()
  })

  it('keeps the token purchase link next to a partial reply', async () => {
    const user = userEvent.setup()
    vi.mocked(followTurn).mockResolvedValueOnce(
      settled({
        content: 'partial',
        errorKind: 'insufficient_tokens',
        status: 'failed',
        clientError: true,
      }),
    )
    render(<ChatInterface {...defaultProps} />)
    await ask(user, 'explain')
    expect(await screen.findByText('partial')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'insufficient_balance_get_tokens' }))
    expect(mockNavigate).toHaveBeenCalledWith('/tokens')
  })

  it('reloads a lost reply once and displays the recovered result', async () => {
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(runningSession()).mockResolvedValueOnce(
      storedSession('s1', {
        messages: [
          ...runningSession().messages,
          { id: activeTurn.id, role: 'assistant', content: 'recovered', parentId: 'q1' },
        ],
      }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('server question')
    vi.useFakeTimers()
    try {
      await act(async () => streams[0].finish({ status: 'failed', lost: true, content: 'partial', error: 'lost' }))
      expect(screen.getByText('partial')).toBeVisible()
      expect(getSession).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000)
      })
      expect(screen.getByText('recovered')).toBeVisible()
      expect(screen.queryByText('partial')).toBeNull()
      expect(getSession).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['retry', 'regenerate', 'question'])('rebuilds a missing tree before submitting a %s', async (action) => {
    const user = userEvent.setup()
    const messages = [
      { id: 'q1', role: 'user', content: 'original', parentId: null, timestamp: new Date() },
      { id: 'a1', role: 'assistant', content: 'sibling', parentId: 'q1', timestamp: new Date() },
      {
        id: 'a2',
        role: 'assistant',
        content: 'latest',
        parentId: 'q1',
        timestamp: new Date(),
        status: action === 'retry' ? 'failed' : undefined,
      },
    ]
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession('s1', { messages, customInstruction: 'Explain' }))
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new ApiError('Gone', 404, 'Not Found'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('latest')
    if (action === 'question') await ask(user, 'follow up')
    else await user.click(screen.getByRole('button', { name: action === 'retry' ? 'Retry' : 'Regenerate' }))
    await screen.findByText('Answer')
    expect(createSession).toHaveBeenCalledTimes(1)
    const [note, rebuild] = vi.mocked(createSession).mock.calls[0]
    expect(note).toBe('note-a')
    expect(rebuild).toMatchObject({ rebuild: true, customInstruction: 'Explain' })
    const [question, sibling, latest] = rebuild.messages
    expect(rebuild.messages.map((m) => m.content)).toEqual(['original', 'sibling', 'latest'])
    expect(question.id).not.toBe('q1')
    expect(latest.id).not.toBe('a2')
    expect(sibling.parentId).toBe(question.id)
    expect(latest.parentId).toBe(question.id)
    expect(vi.mocked(startSessionTurn).mock.calls[1][0]).toBe('created-1')
    expect(requestAt(1).turnId).toBe(requestAt().turnId)
    if (action === 'question') expect(requestAt(1).userMessage?.parentId).toBe(latest.id)
    else expect(requestAt(1).parentId).toBe(question.id)
    expect(requestAt(1).replaceFrom).toBe(action === 'retry' ? latest.id : undefined)
    await user.click(screen.getByTestId('save-as-note'))
    expect(saveConversationAsNote).toHaveBeenCalledWith('created-1', requestAt(1).turnId)
    await user.click(screen.getByRole('button', { name: 'Previous branch' }))
    const previous = action === 'regenerate' ? latest : sibling
    await user.click(screen.getByRole('button', { name: 'Like this answer' }))
    expect(setMessageFeedback).toHaveBeenCalledWith('created-1', previous.id, 'up', undefined)
    await user.click(screen.getByTestId('select-s1'))
    await screen.findByText('latest')
    await user.click(screen.getByTestId('save-as-note'))
    expect(saveConversationAsNote).toHaveBeenCalledWith('s1', 'a2')
  })

  it('moves the detached draft across a 404 rebuild and restores it on reopening', async () => {
    const user = userEvent.setup()
    ;(getSession as Mock)
      .mockResolvedValueOnce(storedSession('gone', { noteId: '' }))
      .mockResolvedValueOnce(storedSession('created-1', { noteId: '' }))
    let release!: () => void
    vi.mocked(startSessionTurn).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          release = () => reject(new ApiError('Gone', 404, 'Not Found'))
        }),
    )
    const view = render(
      <ChatInterface {...defaultProps} noteId="note-a" openSession={{ sessionId: 'gone', nonce: 1 }} />,
    )
    await screen.findByText('answer of gone')
    await ask(user, 'resend')
    await user.type(screen.getByRole('textbox'), 'follow-up draft')
    await act(async () => release())
    expect(screen.getByTestId('active-session')).toHaveTextContent('created-1')
    expect(screen.getByRole('textbox')).toHaveValue('follow-up draft')
    expect(vi.mocked(createSession).mock.calls[0][0]).toBeNull()
    view.unmount()
    render(<ChatInterface {...defaultProps} noteId="note-a" openSession={{ sessionId: 'created-1', nonce: 2 }} />)
    await screen.findByText('answer of created-1')
    expect(screen.getByRole('textbox')).toHaveValue('follow-up draft')
  })

  it('tells the reader when a listed conversation has disappeared', async () => {
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => null)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation is no longer available.')
  })

  it('creates an unbound conversation when no note is open', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    render(<ChatInterface {...defaultProps} />)

    await ask(user, 'hello')
    await answer(streams, 0, 'hi')

    expect(getSessionsForNote).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(requestAt().create?.noteId).toBeUndefined()
  })

  it('regenerates the latest answer as a sibling branch with the newly selected model', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      model: 'gpt-4',
      messages: [
        { id: 'q1', role: 'user', content: 'first question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'first answer', timestamp: new Date(), model: 'gpt-4' },
        { id: 'q2', role: 'user', content: 'second question', timestamp: new Date() },
        { id: 'a2', role: 'assistant', content: 'second answer', timestamp: new Date(), model: 'gpt-4' },
      ],
    }))
    const { rerender } = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('second answer')).toBeInTheDocument())

    await user.click(screen.getByTestId('pick-model'))
    rerender(<ChatInterface {...defaultProps} selection={selection('gpt-5')} noteId="note-a" />)
    await user.click(screen.getByRole('button', { name: 'Regenerate' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt()).toMatchObject({ parentId: 'q2', model: 'gpt-5' })
    expect(requestAt().userMessage).toBeUndefined()
    expect(requestAt().replaceFrom).toBeUndefined()
    await act(async () => {
      streams[0].emit({ content: 'better answer' })
      streams[0].emit({
        usage: { prompt_tokens: 3, completion_tokens: 4, cost: 1 },
      })
      streams[0].finish()
    })

    await waitFor(() => expect(screen.getByText('better answer')).toBeInTheDocument())
    expect(screen.queryByText('second answer')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('2/2')
    expect(screen.getByTestId('message-usage')).toHaveTextContent('3/4')
    expect(trackTokenDeducted).toHaveBeenCalledWith({
      model: 'gpt-5',
      action_type: 'chat',
      prompt_tokens: 3,
      completion_tokens: 4,
      cost: 1,
    })
    expect(trackChatMessageSent).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Previous branch' }))
    expect(screen.getByText('second answer')).toBeInTheDocument()
    expect(screen.queryByText('better answer')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('1/2')

    await user.click(screen.getByRole('button', { name: 'Next branch' }))
    expect(screen.getByText('better answer')).toBeInTheDocument()
  })

  it('disables branch navigation while a reply is streaming', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      model: 'gpt-4',
      messages: [
        { id: 'q1', role: 'user', content: 'first question', timestamp: new Date(), parentId: null },
        { id: 'a1', role: 'assistant', content: 'first answer', timestamp: new Date(), parentId: 'q1' },
        { id: 'a2', role: 'assistant', content: 'second answer', timestamp: new Date(), parentId: 'q1' },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('second answer')).toBeInTheDocument())
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('2/2')

    await user.click(screen.getByRole('button', { name: 'Regenerate' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Previous branch' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next branch' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Previous branch' }))
    expect(screen.getByText('second answer')).toBeInTheDocument()
    expect(screen.queryByText('first answer')).not.toBeInTheDocument()

    await act(async () => {
      streams[0].emit({ content: 'third answer' })
      streams[0].finish()
    })
    await waitFor(() => expect(screen.getByText('third answer')).toBeInTheDocument())
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('3/3')
    expect(screen.getByRole('button', { name: 'Previous branch' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Previous branch' }))
    expect(screen.getByText('second answer')).toBeInTheDocument()
  })

  it('keeps the old answer reachable when regeneration fails', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'old answer', timestamp: new Date() },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('old answer')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Regenerate' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => streams[0].fail(new Error('Proxy error: 503')))

    expect(screen.getByText('Proxy error: 503')).toBeInTheDocument()
    expect(screen.getByTestId('branch-position')).toHaveTextContent('2/2')
    await user.click(screen.getByRole('button', { name: 'Previous branch' }))
    expect(screen.getByText('old answer')).toBeInTheDocument()
    expect(screen.queryByText('Proxy error: 503')).not.toBeInTheDocument()
  })

  it('edits a sent question and resends it as a sibling branch without dropping the old one', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      model: 'gpt-4',
      messages: [
        { id: 'q1', role: 'user', content: 'first question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'first answer', timestamp: new Date(), model: 'gpt-4' },
        { id: 'q2', role: 'user', content: 'second question', timestamp: new Date() },
        { id: 'a2', role: 'assistant', content: 'second answer', timestamp: new Date(), model: 'gpt-4' },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('second answer')).toBeInTheDocument())

    await user.click(screen.getAllByRole('button', { name: 'Edit' })[1])
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('second question')

    await user.clear(screen.getByPlaceholderText('Ask anything...'))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'edited question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'edited question', parentId: 'a1' })
    expect(screen.queryByText('Editing message')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')

    await act(async () => {
      streams[0].emit({ content: 'edited answer' })
      streams[0].finish()
    })

    await waitFor(() => expect(screen.getByText('edited answer')).toBeInTheDocument())
    expect(screen.queryByText('second answer')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('2/2')
    expect(requestAt().userMessage?.id).not.toBe('q2')
    expect(requestAt().replaceFrom).toBeUndefined()

    await user.click(screen.getByRole('button', { name: 'Previous branch' }))
    expect(screen.getByText('second question')).toBeInTheDocument()
    expect(screen.getByText('second answer')).toBeInTheDocument()
    expect(screen.queryByText('edited answer')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-branch-position')).toHaveTextContent('1/2')

    await user.click(screen.getByRole('button', { name: 'Next branch' }))
    expect(screen.getByText('edited answer')).toBeInTheDocument()
  })

  it('keeps an edit draft when switching away to another branch and sends it as a sibling', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      model: 'gpt-4',
      messages: [
        { id: 'q1', role: 'user', content: 'first question', timestamp: new Date(), parentId: null },
        { id: 'a1', role: 'assistant', content: 'first answer', timestamp: new Date(), parentId: 'q1' },
        { id: 'q2', role: 'user', content: 'second question', timestamp: new Date(), parentId: null },
        { id: 'a2', role: 'assistant', content: 'second answer', timestamp: new Date(), parentId: 'q2' },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('second answer')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByPlaceholderText('Ask anything...'), ' revised')
    await user.click(screen.getAllByRole('button', { name: 'Previous branch' })[0])

    expect(screen.getByText('first answer')).toBeInTheDocument()
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('second question revised')

    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'second question revised', parentId: null })
    await act(async () => {
      streams[0].emit({ content: 'revised answer' })
      streams[0].finish()
    })
    await waitFor(() => expect(screen.getByText('revised answer')).toBeInTheDocument())
    expect(screen.queryByText('Editing message')).not.toBeInTheDocument()
  })

  it('shows questions only for the currently open note, and requires a model to send', async () => {
    setTestLanguage('en')
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" documentMarkdown="# Title" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
    expect(screen.queryByTestId('suggested-questions')).not.toBeInTheDocument()

    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" documentMarkdown="### Entropy" />)
    expect(screen.getByRole('button', { name: 'Explain “Entropy” with an example' })).toBeEnabled()
    view.rerender(<ChatInterface {...defaultProps} selection={selection('', '')} noteId="note-b" documentMarkdown="### Gravity" />)
    expect(await screen.findByRole('button', { name: 'Explain “Gravity” with an example' })).toBeDisabled()
    expect(screen.queryByText('Entropy')).not.toBeInTheDocument()
    expect(startSessionTurn).not.toHaveBeenCalled()
  })

  it("keeps the reader's own questions out of a conversation that already has messages", async () => {
    const suggested = vi.spyOn(suggestedPromptsModule, 'useSuggestedPrompts').mockReturnValue({
      preferences: { version: 1, fromChapters: true, prompts: [{ id: 'p1', text: 'My question' }] },
      loading: false,
      ready: true,
      error: null,
      saveState: 'idle',
      saveError: null,
      savePreferences: vi.fn(),
      retrySave: vi.fn(),
      refresh: vi.fn(),
    })
    try {
      const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
      expect(await screen.findByRole('button', { name: 'My question' })).toBeInTheDocument()
      view.unmount()
      ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
      ;(getSession as Mock).mockImplementation(async () => ({
        ...summary('s1'),
        messages: [{ id: 'q1', role: 'user', content: 'question', timestamp: new Date() }],
      }))
      render(<ChatInterface {...defaultProps} noteId="note-a" />)
      expect(await screen.findByText('question')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'My question' })).not.toBeInTheDocument()
    } finally {
      suggested.mockRestore()
    }
  })

  it('offers three section questions and sends the displayed text on click', async () => {
    setTestLanguage('zh')
    const user = userEvent.setup()
    const streams = controlledStreams()
    const markdown = '# 论文\n# 1. 搜索\n# 2. 排序\n# 3. 最短路径\n# 4. 索引'
    render(<ChatInterface {...defaultProps} noteId="paper/paper-1" documentMarkdown={markdown} />)
    const group = await screen.findByRole('group', { name: '建议提问' })
    const suggestions = within(group).getAllByRole('button')
    expect(suggestions.map((button) => button.textContent)).toEqual([
      '用一个例子讲清“搜索”',
      '“排序”为什么重要？',
      '出两道题考考我：“最短路径”',
    ])
    expect(startSessionTurn).not.toHaveBeenCalled()
    const question = suggestions[2].textContent
    await user.click(suggestions[2])

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(streams[0].request.userMessage?.content).toBe(question)
    expect(screen.queryByTestId('suggested-questions')).not.toBeInTheDocument()
    await act(async () => {
      streams[0].emit({ content: 'answer' })
      streams[0].emit({
        usage: { prompt_tokens: 12, completion_tokens: 7, cost: 0 },
      })
      streams[0].finish()
    })
    await waitFor(() => expect(screen.getByTestId('message-usage')).toHaveTextContent('12/7'))
  })

  it('saves non-finite stream usage as zero token counts', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [{ id: 'q1', role: 'user', content: 'question', timestamp: new Date() }],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('question')).toBeInTheDocument())

    await ask(user, 'next question')
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => {
      streams[0].emit({ content: 'answer' })
      streams[0].emit({
        usage: {
          prompt_tokens: Number.NaN,
          completion_tokens: Number.POSITIVE_INFINITY,
          cost: Number.NaN,
        },
      })
      streams[0].finish()
    })

    expect(screen.getByTestId('message-usage')).toHaveTextContent('0/0')
  })

  it('shows each assistant reply token usage and hides suggestions once a conversation has messages', async () => {
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        {
          id: 'a1',
          role: 'assistant',
          content: 'answer',
          timestamp: new Date(),
          parentId: 'q1',
          usage: { promptTokens: 30, completionTokens: 9 },
        },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" documentMarkdown="### Entropy" />)
    await waitFor(() => expect(screen.getByTestId('message-usage')).toHaveTextContent('30/9'))
    expect(screen.getAllByTestId('message-usage')).toHaveLength(1)
    expect(screen.queryByTestId('suggested-questions')).not.toBeInTheDocument()
  })

  it('exports the current branch as a Markdown file and saves it as a note', async () => {
    const user = userEvent.setup()
    const createObjectURL = vi.fn(() => 'blob:chat-export')
    const revokeObjectURL = vi.fn()
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    let downloaded: { download: string; href: string | null } | null = null
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = { download: this.download, href: this.getAttribute('href') }
    })
    ;(exportConversation as Mock).mockResolvedValueOnce({
      fileName: 'Entropy.md',
      content: '# Entropy\n\n## User\n\nquestion\n\n## Assistant\n\ncurrent answer\n',
    })
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'old answer', timestamp: new Date(), parentId: 'q1' },
        { id: 'a2', role: 'assistant', content: 'current answer', timestamp: new Date(), parentId: 'q1' },
      ],
    }))
    try {
      render(<ChatInterface {...defaultProps} noteId="note-a" />)
      await waitFor(() => expect(screen.getByText('current answer')).toBeInTheDocument())

      await user.click(screen.getByTestId('export-markdown'))
      await waitFor(() => expect(exportConversation).toHaveBeenCalledWith('s1', 'a2'))
      expect(click).toHaveBeenCalledTimes(1)
      const blob = createObjectURL.mock.calls[0][0] as Blob
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(blob)
      })
      expect(text).toContain('current answer')
      expect(text).not.toContain('old answer')
      expect(downloaded).toEqual({ download: 'Entropy.md', href: 'blob:chat-export' })
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:chat-export')

      await user.click(screen.getByTestId('save-as-note'))
      await waitFor(() => expect(saveConversationAsNote).toHaveBeenCalledWith('s1', 'a2'))
      expect(await screen.findByRole('status')).toHaveTextContent('Saved as note')
    } finally {
      click.mockRestore()
      if (originalCreate) Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreate })
      else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
      if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevoke })
      else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    }
  })

  it('saves a branch as a note once and links to open the new note', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    }))
    let finishSave: () => void = () => undefined
    ;(saveConversationAsNote as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = () => resolve({ taskId: 'note-new', fileName: 'Entropy.md', title: 'Entropy' })
        }),
    )
    const onNoteSaved = vi.fn()
    const onOpenNote = vi.fn()
    render(<ChatInterface {...defaultProps} noteId="note-a" onNoteSaved={onNoteSaved} onOpenNote={onOpenNote} />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('save-as-note'))
    fireEvent.click(screen.getByTestId('save-as-note'))
    await waitFor(() => expect(saveConversationAsNote).toHaveBeenCalledTimes(1))
    await act(async () => finishSave())

    expect(await screen.findByRole('status')).toHaveTextContent('Saved as note')
    expect(onNoteSaved).toHaveBeenCalledWith({ taskId: 'note-new', fileName: 'Entropy.md', title: 'Entropy' })
    await user.click(screen.getByRole('button', { name: 'Open note' }))
    expect(onOpenNote).toHaveBeenCalledWith({ taskId: 'note-new', fileName: 'Entropy.md', title: 'Entropy' })
  })

  it.each([['en', 'offline', 'offline'], ...errorCases.map(([message, expected]) => ['zh', message, expected])])(
    'explains failed exports and note saves in %s for %s',
    async (lng, message, expected) => {
      setTestLanguage(lng === 'zh' ? 'zh' : 'en')
      const user = userEvent.setup()
      ;(exportConversation as Mock).mockRejectedValueOnce(new Error(message))
      ;(saveConversationAsNote as Mock).mockRejectedValueOnce(new Error(message))
      ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
      ;(getSession as Mock).mockImplementation(async () => ({
        ...summary('s1'),
        messages: [
          { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
          { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
        ],
      }))
      render(<ChatInterface {...defaultProps} noteId="note-a" />)
      await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())

      await user.click(screen.getByTestId('export-markdown'))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        lng === 'zh' ? `未能导出这条对话。${expected}` : `Could not export this conversation. ${expected}`,
      )

      await user.click(screen.getByTestId('save-as-note'))
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(
          lng === 'zh' ? `未能保存这条笔记。${expected}` : `Could not save this note. ${expected}`,
        ),
      )
    },
  )

  it('likes, dislikes, updates the reason and cancels feedback on an assistant reply', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date() },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Like this answer' }))
    await waitFor(() => expect(screen.getByTestId('feedback-state')).toHaveTextContent('up'))
    expect(setMessageFeedback).toHaveBeenNthCalledWith(1, 's1', 'a1', 'up', undefined)

    await user.type(screen.getByLabelText('Feedback reason (optional)'), 'clear{Enter}')
    await waitFor(() => expect(screen.getByTestId('feedback-state')).toHaveTextContent('up:clear'))
    expect(setMessageFeedback).toHaveBeenLastCalledWith('s1', 'a1', 'up', 'clear')

    await user.click(screen.getByRole('button', { name: 'Dislike this answer' }))
    await waitFor(() => expect(screen.getByTestId('feedback-state')).toHaveTextContent('down'))
    expect(setMessageFeedback).toHaveBeenLastCalledWith('s1', 'a1', 'down', undefined)

    await user.click(screen.getByRole('button', { name: 'Dislike this answer' }))
    await waitFor(() => expect(screen.queryByTestId('feedback-state')).not.toBeInTheDocument())
    expect(clearMessageFeedback).toHaveBeenCalledWith('s1', 'a1')
  })

  it('keeps the previous feedback and warns when saving it fails', async () => {
    const user = userEvent.setup()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), feedback: { rating: 'down' } },
      ],
    }))
    ;(setMessageFeedback as Mock).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByTestId('feedback-state')).toHaveTextContent('down'))

    await user.click(screen.getByRole('button', { name: 'Like this answer' }))

    expect((await screen.findByRole('alert')).textContent).toBe('Could not save your feedback. offline')
    expect(screen.getByTestId('feedback-state')).toHaveTextContent('down')
  })

  it('cancels editing and restores the unsent draft', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(async () => [summary('s1')])
    ;(getSession as Mock).mockImplementation(async () => ({
      ...summary('s1'),
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date() },
      ],
    }))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'half typed')

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('question')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByText('Editing message')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('half typed')
    expect(streams).toHaveLength(0)
  })

  const loadingBlockedNotice =
    'Your message was not sent because the chat history is still loading. Press Enter again when it finishes.'

  function defaultsFor(model: string) {
    const chat = { profile_id: 'p1', profile_name: 'Study', endpoint_id: 'openai', model, source: 'saved', invalidated: null }
    return { defaults: { chat } }
  }

  function pendingDefaults(times = 1) {
    let resolve!: (response: ReturnType<typeof defaultsFor>) => void
    let reject!: (error: Error) => void
    const pending = new Promise((done, fail) => {
      resolve = done
      reject = fail
    })
    for (let index = 0; index < times; index += 1) settings.getModelDefaults.mockReturnValueOnce(pending)
    return { resolve, reject }
  }

  function NotesChat({ course = 'empty', hidden = false }: { course?: string; hidden?: boolean }) {
    const notes = useNoteManagement()
    useCourseNoteSelection({
      notes: notes.notes,
      folders: [],
      ready: notes.notesLoaded,
      notesLoaded: notes.notesLoaded,
      courseId: course,
      cardOpen: false,
      selectedNoteId: notes.selectedNoteId,
      courseOf: (note) => note.courseId ?? null,
      selectCourse: vi.fn(),
      openNote: notes.setSelectedNoteId,
    })
    return hidden ? null : (
      <ChatInterface
        noteId={notes.selectedNote?.taskId ?? null}
        selection={notes.chatSelection}
      />
    )
  }

  describe('Chat draft defaults', () => {
    beforeEach(() => {
      mockChatModels = ['first', 'shared', 'second', 'gpt-5'].map((id) => ({ id, name: id, endpoint_id: 'openai' }))
      settings.getModelDefaults.mockResolvedValue(defaultsFor('shared'))
    })

    async function openEmptyCourse() {
      vi.mocked(getSessionsForNote).mockResolvedValueOnce([summary('old')])
      ;(getSession as Mock).mockResolvedValueOnce(storedSession('old', { model: 'first' }))
      const view = render(<NotesChat course="course" />, { wrapper: ModelDefaultsProvider })
      await screen.findByText('answer of old')
      expect(screen.getByTestId('selected-model')).toHaveTextContent('first')
      view.rerender(<NotesChat />)
      expect(screen.getByTestId('active-session')).toHaveTextContent('draft')
      return view
    }

    it('uses the saved model for the first turn after switching to an empty course', async () => {
      await openEmptyCourse()
      await ask(userEvent.setup(), 'New topic')
      expect(requestAt()).toMatchObject({ create: { noteId: null }, model: 'shared', provider: 'openai' })
    })

    it('keeps the manual model when reopening the same empty course draft', async () => {
      const user = userEvent.setup()
      const view = await openEmptyCourse()
      await user.click(screen.getByTestId('pick-model'))
      view.rerender(<NotesChat hidden />)
      view.rerender(<NotesChat />)
      await ask(user, 'Manual')
      expect(requestAt()).toMatchObject({ model: 'gpt-5', provider: 'openai' })
    })

    it('keeps the empty course draft until retry resolves the default', async () => {
      settings.getModelDefaults.mockRejectedValueOnce(new Error('Defaults unavailable'))
      await openEmptyCourse()
      await retryDraft('shared')
    })

    async function retryDraft(model: string) {
      const user = userEvent.setup()
      const input = screen.getByPlaceholderText('Ask anything...')
      await user.type(input, 'Pending{Enter}')
      expect(startSessionTurn).not.toHaveBeenCalled()
      expect(input).toHaveValue('Pending')
      expect(screen.getByTestId('selected-model')).toBeEmptyDOMElement()
      expect(screen.getByRole('alert')).toHaveTextContent('Defaults unavailable')
      await user.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(screen.getByTestId('selected-model')).toHaveTextContent(model))
      expect(input).toHaveValue('Pending')
      expect(startSessionTurn).not.toHaveBeenCalled()
      await user.type(input, '{Enter}')
      expect(startSessionTurn).toHaveBeenCalledOnce()
      expect(requestAt()).toMatchObject({ model, provider: 'openai', userMessage: { content: 'Pending' } })
    }

    it('reports a failed refresh after a profile edit and keeps the saved default for the next draft', async () => {
      setTestLanguage('en')
      const user = userEvent.setup()
      const profile = {
        profile_id: 'p1', name: 'Study', provider_id: 'pi', endpoint_id: 'openai',
        model: 'shared', mode: '', thinking: '', system_prompt: '',
      }
      const models = mockChatModels.map(({ id, endpoint_id }) => ({ id, endpoint_id, label: id, thinking_options: [] }))
      settings.getProfiles.mockResolvedValue({ profiles: [profile] })
      settings.getAgentProviders.mockResolvedValue({
        providers: [{ provider_id: 'pi', label: 'pi', extends: 'pi', models, modes: [], thinking_options: [] }],
      })
      settings.updateProfile.mockImplementation(async (profile_id, input) => ({ ...input, profile_id }))
      const view = render(<ProfilesProvider><ProfilesSettings /></ProfilesProvider>, { wrapper: ModelDefaultsProvider })
      await user.click(await screen.findByRole('button', { name: 'Edit profile Study' }))
      await user.selectOptions(screen.getByLabelText('Model'), 'second')
      const refresh = pendingDefaults()
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
      expect(settings.updateProfile).toHaveBeenCalledWith('p1', expect.objectContaining({ model: 'second' }))
      view.rerender(<ProfilesProvider><DefaultModelsSettings /></ProfilesProvider>)
      await act(async () => refresh.reject(new ApiError('Defaults unavailable', 500, 'Server Error')))
      expect(screen.getByRole('alert')).toHaveTextContent('Defaults unavailable')
      view.rerender(<NotesChat />)
      await waitFor(() => expect(screen.getByTestId('selected-model')).toHaveTextContent('shared'))
      await ask(user, 'after refresh')
      expect(startSessionTurn).toHaveBeenCalledOnce()
      expect(requestAt()).toMatchObject({
        model: 'shared',
        provider: 'openai',
        userMessage: { content: 'after refresh' },
      })
    })

    it('disables settings controls during a retry', async () => {
      const user = userEvent.setup()
      settings.getProfiles.mockResolvedValue({ profiles: [] })
      settings.getAgentProviders.mockResolvedValue({ providers: [] })
      settings.getModelDefaults.mockRejectedValueOnce(new Error('Defaults unavailable'))
      const pending = pendingDefaults()
      render(<ProfilesProvider><DefaultModelsSettings /></ProfilesProvider>, { wrapper: ModelDefaultsProvider })
      const retry = await screen.findByRole('button', { name: 'Retry' })
      await user.click(retry)
      expect(retry).toBeDisabled()
      const chatDefaults = screen.getByRole('group', { name: 'Chat' })
      expect(within(chatDefaults).getByTestId('model-selector')).toHaveAttribute('data-disabled', 'true')
      await act(async () => pending.resolve(defaultsFor('shared')))
      expect(within(chatDefaults).getByTestId('model-selector')).toHaveAttribute('data-disabled', 'false')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  it('keeps the message until Enter is pressed again after the default model loads', async () => {
    const user = userEvent.setup()
    const pending = pendingDefaults()
    render(<NotesChat />, { wrapper: ModelDefaultsProvider })
    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'draft{Enter}')

    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('draft')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your message was not sent because your default model is still loading. Press Enter again when it finishes.',
    )

    await act(async () => pending.resolve(defaultsFor('gpt-5')))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(textarea).toHaveValue('draft')
    expect(startSessionTurn).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(startSessionTurn).toHaveBeenCalledTimes(1)
    expect(requestAt()).toMatchObject({ model: 'gpt-5', provider: 'openai', userMessage: { content: 'draft' } })
  })

  it('keeps the message and offers a retry when loading the default model fails', async () => {
    const user = userEvent.setup()
    settings.getModelDefaults
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(defaultsFor('gpt-5'))
    render(<NotesChat />, { wrapper: ModelDefaultsProvider })
    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'draft{Enter}')
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Could not load your default model. Failed to fetch.')
    expect(alert).toHaveTextContent('Choose a model or retry.')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(settings.getModelDefaults).toHaveBeenCalledTimes(2)
    expect(textarea).toHaveValue('draft')
    expect(startSessionTurn).not.toHaveBeenCalled()
  })

  it('does not send while the note history is still loading and says why on Enter', async () => {
    const user = userEvent.setup()
    controlledStreams()
    let finishLoading: () => void = () => undefined
    ;(getSessionsForNote as Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishLoading = () => resolve([])
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'too early')
    await user.keyboard('{Enter}')
    await user.keyboard('{Enter}')

    expect(screen.getByRole('status')).toHaveTextContent(loadingBlockedNotice)
    expect(textarea).toHaveValue('too early')
    expect(startSessionTurn).not.toHaveBeenCalled()

    await act(async () => finishLoading())

    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(textarea).toHaveValue('too early')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(startSessionTurn).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(1))
    expect(requestAt().userMessage?.content).toBe('too early')
  })

  it.each([
    ['unfinished', 'success'],
    ['', 'success'],
    ['unfinished', 'failure'],
  ])('explains blocked Enter while switching chats with draft "%s" on %s', async (draft, outcome) => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const aKey = 'swl_chat_draft_v3:conversation/A'
    const bKey = 'swl_chat_draft_v3:conversation/B'
    let finish!: () => void
    ;(getSessionsForNote as Mock).mockResolvedValueOnce([summary('A'), summary('B')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession('A')).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () => (outcome === 'success' ? resolve(storedSession('B')) : reject(new Error('offline')))
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of A')
    const input = screen.getByPlaceholderText('Ask anything...')
    if (draft) await user.type(input, draft)
    await user.click(screen.getByTestId('select-B'))
    expect(input).toHaveAttribute('readonly')
    expect(input).toHaveValue('')
    await user.click(input)
    await user.keyboard('{Enter}{Enter}')

    expect(screen.getByRole('status')).toHaveTextContent(loadingBlockedNotice)
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(localStorage.getItem(aKey)).toBe(draft || null)
    expect(localStorage.getItem(bKey)).toBeNull()

    await act(async () => finish())
    if (outcome === 'success') await screen.findByText('answer of B')
    else expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this conversation.')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(input).not.toHaveAttribute('readonly')
    expect(input).toHaveValue(outcome === 'success' ? '' : draft)
    expect(localStorage.getItem(aKey)).toBe(draft || null)
    expect(localStorage.getItem(bKey)).toBeNull()
    expect(startSessionTurn).not.toHaveBeenCalled()

    if (draft && outcome === 'failure') {
      await user.keyboard('{Enter}')
      await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(1))
      expect(streams[0].request.userMessage?.content).toBe(draft)
    }
  })

  it('shows no notice when Enter is pressed on an empty input while history loads', async () => {
    const user = userEvent.setup()
    controlledStreams()
    ;(getSessionsForNote as Mock).mockImplementation(() => new Promise(() => undefined))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    await user.click(screen.getByPlaceholderText('Ask anything...'))
    await user.keyboard('{Enter}')

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(startSessionTurn).not.toHaveBeenCalled()
  })

  it('clears the loading notice after the history fails and sends once on Enter', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    let failLoading: (error: Error) => void = () => undefined
    ;(getSessionsForNote as Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failLoading = reject
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'still mine')
    await user.keyboard('{Enter}')
    expect(screen.getByRole('status')).toHaveTextContent(loadingBlockedNotice)

    await act(async () => failLoading(new Error('offline')))

    await screen.findByRole('alert')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(textarea).toHaveValue('still mine')
    expect(streams).toHaveLength(0)

    await user.keyboard('{Enter}')
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(streams[0].request.userMessage?.content).toBe('still mine')
    expect(startSessionTurn).toHaveBeenCalledTimes(1)
  })

  const notesLoadingNotice =
    'Your message was not sent because your notes are still loading. Press Enter again when they finish.'
  const papersLoadingNotice =
    'Your message was not sent because your papers are still loading. Press Enter again when they finish.'
  const notesFailedNotice =
    'Your notes could not be loaded, so messages cannot be sent yet. What you type here is kept.'

  it('keeps input typed while the document opens and sends it into the opened conversation', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession('s1'))
    const retry = vi.fn()
    const view = render(<ChatInterface {...defaultProps} noteId={null} opening={{ failed: false, retry }} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await user.type(textarea, 'typed early')
    await user.keyboard('{Enter}')
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent(notesLoadingNotice)
    expect(textarea).toHaveValue('typed early')
    const selection = textarea.selectionStart

    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" opening={null} />)
    await screen.findByText('answer of s1')
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    const liveTextarea = screen.getByPlaceholderText('Ask anything...')
    expect(liveTextarea).toBe(textarea)
    expect(liveTextarea).toHaveValue('typed early')
    expect(liveTextarea.selectionStart).toBe(selection)

    await user.keyboard('{Enter}')
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(vi.mocked(startSessionTurn).mock.calls[0][0]).toBe('s1')
    expect(requestAt().userMessage?.content).toBe('typed early')
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  it('creates the note conversation from input typed while the document opens', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockResolvedValue([])
    const retry = vi.fn()
    const view = render(<ChatInterface {...defaultProps} noteId={null} opening={{ failed: false, retry }} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await ask(user, 'first question')
    expect(screen.getByRole('status')).toHaveTextContent(notesLoadingNotice)

    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" opening={null} />)
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(textarea).toHaveValue('first question')

    await user.keyboard('{Enter}')
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().create?.noteId).toBe('note-a')
    expect(requestAt().userMessage?.content).toBe('first question')
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  it('shows the opening failure alert with retry and keeps the message unsent', async () => {
    const user = userEvent.setup()
    const retry = vi.fn()
    render(<ChatInterface {...defaultProps} noteId={null} opening={{ failed: true, retry }} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await ask(user, 'waiting')

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(notesFailedNotice)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledOnce()
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('waiting')
  })

  it('keeps paper and note opening drafts apart and names the paper surface', async () => {
    const user = userEvent.setup()
    const retry = vi.fn()
    const view = render(
      <ChatInterface {...defaultProps} surface="paper" noteId={null} opening={{ failed: false, retry }} />,
    )

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await ask(user, 'paper question')
    expect(screen.getByRole('status')).toHaveTextContent(papersLoadingNotice)
    expect(readDraft(openingSlot('paper'))).toBe('paper question')
    expect(readDraft(openingSlot('note'))).toBe('')

    view.rerender(
      <ChatInterface {...defaultProps} surface="note" noteId={null} opening={{ failed: false, retry }} />,
    )
    expect(textarea).toHaveValue('')
    expect(readDraft(openingSlot('note'))).toBe('')
  })

  it('keeps the message and sends it when opening ends with no note', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const retry = vi.fn()
    const view = render(<ChatInterface {...defaultProps} noteId={null} opening={{ failed: false, retry }} />)

    const textarea = screen.getByPlaceholderText('Ask anything...')
    await ask(user, 'no note')
    expect(startSessionTurn).not.toHaveBeenCalled()

    view.rerender(<ChatInterface {...defaultProps} noteId={null} opening={null} />)
    expect(textarea).toHaveValue('no note')

    await user.keyboard('{Enter}')
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().create?.noteId ?? null).toBeNull()
    expect(requestAt().userMessage?.content).toBe('no note')
    await act(async () => streams[0].finish({ content: 'answer' }))
  })
})

describe('ChatInterface - chat scope, attachments and instructions', () => {
  const defaultProps = {
    selection: selection(),
  }

  const courses = [
    {
      id: 'course-1',
      name: 'Biology',
      sort_order: 0,
      prerequisite_ids: [],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ]
  const notes = [
    {
      task_id: 'note-1',
      file_name: 'cells.md',
      display_name: 'Cell Biology',
      mtime: 1,
      size: 10,
      course_id: 'course-1',
    },
    { task_id: 'note-2', file_name: 'genetics.md', mtime: 2, size: 20 },
  ]
  const attachment = {
    id: 'att-1',
    name: 'notes.txt',
    mime_type: 'text/plain',
    kind: 'text' as const,
    size: 12,
  }

  function respondWithAnswer(): void {
    vi.mocked(followTurn).mockResolvedValue(settled())
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mockChatModels = []
    ;(apiService.uploadChatAttachment as Mock).mockReset()
    ;(apiService.getChatInstruction as Mock).mockResolvedValue({
      instruction: 'Be helpful.',
      default_instruction: 'Default instruction.',
      is_custom: true,
      max_length: 4000,
    })
    ;(apiService.listCourses as Mock).mockResolvedValue(courses)
    ;(apiService.listHtmlNotes as Mock).mockResolvedValue(notes)
    ;(getSessionsForNote as Mock).mockResolvedValue([])
    ;(getSession as Mock).mockResolvedValue(null)
    ;(setSessionExtras as Mock).mockResolvedValue(undefined)
  })

  it('selects a course and notes by keyboard, removes a tag and sends the source scope to the server path', async () => {
    const user = userEvent.setup()
    respondWithAnswer()
    render(
      <ChatInterface
        {...defaultProps}
        noteId="note-1"
        resourceScope={{ kind: 'paper_reader', task_id: 'note-1', file_name: 'note.md' }}
      />,
    )

    const trigger = screen.getByRole('button', { name: /^Sources/ })
    await waitFor(() => expect(trigger).toBeEnabled())
    trigger.focus()
    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    const courseCheckbox = await within(dialog).findByRole('checkbox', { name: 'Biology' })
    const cellNoteCheckbox = within(dialog).getByRole('checkbox', { name: /Cell Biology/ })
    const geneticsNoteCheckbox = within(dialog).getByRole('checkbox', { name: 'genetics.md' })

    courseCheckbox.focus()
    await user.keyboard(' ')
    cellNoteCheckbox.focus()
    await user.keyboard('{Enter}')
    geneticsNoteCheckbox.focus()
    await user.keyboard(' ')

    const tags = within(dialog).getByRole('list', { name: 'Selected sources' })
    expect(within(tags).getAllByRole('listitem')).toHaveLength(3)
    await user.click(within(dialog).getByRole('button', { name: 'Remove genetics.md' }))
    expect(within(tags).queryByText('genetics.md')).not.toBeInTheDocument()
    expect(within(tags).getByText('Biology')).toBeInTheDocument()
    expect(within(tags).getByText('Cell Biology')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Done' }))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Compare these sources')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request.resourceScope).toEqual({ note_ids: ['note-1'], course_ids: ['course-1'] })
    expect(request.documentScope).toBeUndefined()
    expect(request).not.toHaveProperty('customInstruction')
    expect(apiService.getChatInstruction).not.toHaveBeenCalled()
    expect(request).not.toHaveProperty('persona_id')
    expect(request.create).toMatchObject({
      resourceScope: { note_ids: ['note-1'], course_ids: ['course-1'] },
      customInstruction: null,
    })
  })

  it('uploads an attachment, sends its metadata and shows it on the user message', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(attachment)
    respondWithAnswer()
    render(
      <ChatInterface
        {...defaultProps}
        noteId="note-1"
        resourceScope={{ kind: 'paper_reader', task_id: 'note-1', file_name: 'note.md' }}
      />,
    )

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    expect(await screen.findByTestId('pending-attachment')).toHaveTextContent('notes.txt')
    expect(screen.getByRole('button', { name: 'Remove attachment notes.txt' })).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Summarize this file')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request.userMessage?.attachments).toEqual([attachment])
    expect(request.documentScope).toEqual({ kind: 'paper_reader', task_id: 'note-1', file_name: 'note.md' })
    expect(await screen.findByTestId('message-attachment')).toHaveTextContent('notes.txt')
    await waitFor(() => expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument())
  })

  it('shows uploading state, blocks sending, and ignores a removed upload result', async () => {
    const user = userEvent.setup()
    let resolveUpload: (value: typeof attachment) => void = () => undefined
    ;(apiService.uploadChatAttachment as Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve
        }),
    )
    render(<ChatInterface {...defaultProps} />)

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    expect(await screen.findByText('Uploading...')).toBeInTheDocument()
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'wait for upload')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Remove attachment notes.txt' }))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    await act(async () => resolveUpload(attachment))

    await waitFor(() => expect(apiService.deleteChatAttachment).toHaveBeenCalledWith('att-1'))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
  })

  it('consumes pending attachments on send and keeps them on the sent question', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(attachment)
    const streams = controlledStreams()
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Stream this')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(1))

    expect(requestAt().userMessage?.attachments).toEqual([attachment])
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-attachment')).toHaveTextContent('notes.txt')
    expect(apiService.deleteChatAttachment).not.toHaveBeenCalled()

    await act(async () => streams[0].finish({ content: 'Answer' }))
  })

  it('keeps ready pending attachments when the chat unmounts', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(attachment)
    const first = render(<ChatInterface {...defaultProps} />)

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    first.unmount()

    expect(apiService.deleteChatAttachment).not.toHaveBeenCalled()
    expect(localStorage.getItem('swl_chat_attachments_v3:new/')).toContain('att-1')
    render(<ChatInterface {...defaultProps} />)
    await waitFor(() => expect(screen.getByTestId('pending-attachment')).toHaveTextContent('notes.txt'))
    expect(apiService.deleteChatAttachment).not.toHaveBeenCalled()
  })

  it.each(errorCases)('updates an upload failure when the language changes for %s', async (message, expected) => {
    setTestLanguage('zh')
    vi.mocked(apiService.uploadChatAttachment).mockRejectedValueOnce(new Error(message))
    const { rerender } = render(<ChatInterface {...defaultProps} />)
    await userEvent.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(`上传失败 notes.txt: ${expected}`)

    setTestLanguage('en')
    rerender(<ChatInterface {...defaultProps} />)
    expect(screen.getByRole('alert')).toHaveTextContent(`Could not upload notes.txt: ${message}`)
  })

  it('shows the server error when an attachment upload fails', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockRejectedValue(new Error('File is too large.'))
    render(<ChatInterface {...defaultProps} />)

    await user.upload(screen.getByTestId('chat-attachment-input'), new File(['x'], 'notes.txt', { type: 'text/plain' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not upload notes.txt: File is too large.')
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
  })

  it('restores source tags and the conversation instruction override', async () => {
    const user = userEvent.setup()
    const scope = { note_ids: ['note-1'], course_ids: ['course-1'] }
    const summary = {
      id: 'conv-scoped',
      noteId: 'note-1',
      title: 'Scoped chat',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: scope,
      customInstruction: 'Use a formal tone.',
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())
    expect(screen.getByTestId('chat-header')).toHaveAttribute('data-custom-instruction', 'true')

    await user.click(await screen.findByRole('button', { name: 'Sources: {{names}}' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    const tags = within(dialog).getByRole('list', { name: 'Selected sources' })
    expect(within(tags).getByText('Biology')).toBeInTheDocument()
    expect(within(tags).getByText('Cell Biology')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Done' }))

    await user.click(screen.getByTestId('open-instructions'))
    const textarea = screen.getByLabelText('Chat instruction')
    expect(textarea).toHaveValue('Use a formal tone.')
    await user.clear(textarea)
    await user.type(textarea, 'Conversation override.')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(setSessionExtras).toHaveBeenCalledWith('conv-scoped', { customInstruction: 'Conversation override.' }),
    )

    respondWithAnswer()
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Next question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request.resourceScope).toEqual(scope)
    expect(request.customInstruction).toBe('Conversation override.')
  })

  it('keeps the instruction dialog open when saving the conversation override fails', async () => {
    const user = userEvent.setup()
    const summary = {
      id: 'conv-scoped',
      noteId: 'note-1',
      title: 'Scoped chat',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: null,
      customInstruction: 'Use a formal tone.',
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    ;(setSessionExtras as Mock).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())

    await user.click(screen.getByTestId('open-instructions'))
    const textarea = await screen.findByLabelText('Chat instruction')
    await user.clear(textarea)
    await user.type(textarea, 'Conversation override.')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect((await screen.findByRole('alert')).textContent).toBe('Could not save chat instruction. offline')
    expect(screen.getByRole('dialog', { name: 'Chat instructions' })).toBeInTheDocument()
    expect(screen.getByLabelText('Chat instruction')).toHaveValue('Conversation override.')
  })

  it('persists a removed source tag to the active conversation', async () => {
    const user = userEvent.setup()
    const summary = {
      id: 'conv-scoped',
      noteId: 'note-1',
      title: 'Scoped chat',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: { note_ids: ['note-1'], course_ids: [] },
      customInstruction: null,
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())
    await user.click(await screen.findByRole('button', { name: 'Sources: {{names}}' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    await within(dialog).findByRole('list', { name: 'Selected sources' })

    await user.click(within(dialog).getByRole('button', { name: 'Remove Cell Biology' }))
    await waitFor(() => expect(setSessionExtras).toHaveBeenCalledWith('conv-scoped', { resourceScope: null }))
  })

  it('creates the first conversation with the conversation instruction override', async () => {
    const user = userEvent.setup()
    respondWithAnswer()
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.click(screen.getByTestId('open-instructions'))
    const textarea = await screen.findByDisplayValue('Be helpful.')
    await user.clear(textarea)
    await user.type(textarea, 'Explain simply.')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'First question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request.customInstruction).toBe('Explain simply.')
    expect(request.create).toMatchObject({ customInstruction: 'Explain simply.' })
    expect(setSessionExtras).not.toHaveBeenCalled()
  })

  it('uses the conversation instruction saved during the first streaming turn on the accepted session', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const release = () => streams[0].finish({ content: 'Answer' })
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'First question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())

    await user.click(screen.getByTestId('open-instructions'))
    const textarea = await screen.findByDisplayValue('Be helpful.')
    await user.clear(textarea)
    await user.type(textarea, 'Saved while streaming.')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await act(async () => release())
    expect(setSessionExtras).toHaveBeenCalledWith(vi.mocked(startSessionTurn).mock.calls[0][0], {
      customInstruction: 'Saved while streaming.',
    })
  })

  it('clears the conversation instruction reset during the first streaming turn on the accepted session', async () => {
    const user = userEvent.setup()
    ;(apiService.getChatInstruction as Mock).mockResolvedValueOnce({
      instruction: 'Explain simply.',
      default_instruction: 'Default instruction.',
      is_custom: true,
      max_length: 4000,
    })
    const streams = controlledStreams()
    const release = () => streams[0].finish({ content: 'Answer' })
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.click(screen.getByTestId('open-instructions'))
    const firstTextarea = await screen.findByDisplayValue('Explain simply.')
    await user.clear(firstTextarea)
    await user.type(firstTextarea, 'Initial override.')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'First question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())

    await user.click(screen.getByTestId('open-instructions'))
    await user.click(await screen.findByRole('button', { name: 'Reset to default' }))
    expect(await screen.findByDisplayValue('Be helpful.')).toBeEnabled()

    await act(async () => release())
    expect(setSessionExtras).toHaveBeenCalledWith(vi.mocked(startSessionTurn).mock.calls[0][0], {
      customInstruction: null,
    })
  })

  it('omits custom_instruction when the user instruction cannot load', async () => {
    const user = userEvent.setup()
    ;(apiService.getChatInstruction as Mock).mockRejectedValueOnce(new Error('offline'))
    respondWithAnswer()
    render(<ChatInterface {...defaultProps} />)
    await user.click(screen.getByTestId('open-instructions'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load chat instruction. offline')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Hello')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request).not.toHaveProperty('customInstruction')
  })

  it.each([true, false])('omits the instruction after viewing account settings (is_custom=%s)', async (isCustom) => {
    const user = userEvent.setup()
    ;(apiService.getChatInstruction as Mock).mockResolvedValueOnce({
      instruction: 'Be helpful.',
      default_instruction: 'Default instruction.',
      is_custom: isCustom,
      max_length: 4000,
    })
    respondWithAnswer()
    render(<ChatInterface {...defaultProps} />)

    await user.click(screen.getByTestId('open-instructions'))
    expect(await screen.findByDisplayValue(isCustom ? 'Be helpful.' : 'Default instruction.')).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Hello')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request).not.toHaveProperty('customInstruction')
  })

  it('restores the previous source selection when saving it fails', async () => {
    const user = userEvent.setup()
    const summary = {
      id: 'conv-scoped',
      noteId: 'note-1',
      title: 'Scoped chat',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: { note_ids: ['note-1'], course_ids: [] },
      customInstruction: null,
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    ;(setSessionExtras as Mock).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())
    await user.click(await screen.findByRole('button', { name: 'Sources: {{names}}' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    await within(dialog).findByRole('list', { name: 'Selected sources' })

    await user.click(within(dialog).getByRole('button', { name: 'Remove Cell Biology' }))

    expect((await screen.findByRole('alert')).textContent).toBe('Could not save the source selection. offline')
    await waitFor(() => {
      const tags = within(dialog).getByRole('list', { name: 'Selected sources' })
      expect(within(tags).getByText('Cell Biology')).toBeInTheDocument()
    })
  })

  it('keeps the filtered source selection and sends it when pruning unavailable sources fails to save', async () => {
    const user = userEvent.setup()
    respondWithAnswer()
    const summary = {
      id: 'conv-pruned',
      noteId: 'note-1',
      title: 'Scoped chat',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: {
        note_ids: ['note-1', 'note-gone'],
        course_ids: ['course-1', 'course-gone'],
      },
      customInstruction: null,
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    ;(setSessionExtras as Mock).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())

    expect(await screen.findByRole('button', { name: 'Sources: {{names}}' })).toHaveTextContent('Sources {{count}}')
    await user.click(screen.getByRole('button', { name: 'Sources: {{names}}' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    expect(await within(dialog).findByTestId('unavailable-sources')).toHaveTextContent(
      '{{count}} sources are no longer available',
    )
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save the source selection. offline')
    expect(setSessionExtras).toHaveBeenCalledWith('conv-pruned', {
      resourceScope: { note_ids: ['note-1'], course_ids: ['course-1'] },
    })
    expect(within(dialog).queryByText('note-gone')).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Done' }))

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Use the remaining sources')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request.resourceScope).toEqual({ note_ids: ['note-1'], course_ids: ['course-1'] })
  })

  it('regenerates with the question attachments, source scope and conversation instruction', async () => {
    const user = userEvent.setup()
    const scope = { note_ids: ['note-1'], course_ids: ['course-1'] }
    const summary = {
      id: 'conv-regen',
      noteId: 'note-1',
      title: 'Regenerate chat',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: scope,
      customInstruction: 'Regenerate override.',
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date(), attachments: [attachment] },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    render(
      <ChatInterface
        {...defaultProps}
        noteId="note-1"
        resourceScope={{ kind: 'paper_reader', task_id: 'note-1', file_name: 'note.md' }}
      />,
    )
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())
    respondWithAnswer()

    await user.click(screen.getByRole('button', { name: 'Regenerate' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalled())
    const request = requestAt()
    expect(request.parentId).toBe('q1')
    expect(request.userMessage).toBeUndefined()
    expect(screen.getByTestId('message-attachment')).toHaveTextContent('notes.txt')
    expect(request.resourceScope).toEqual(scope)
    expect(request.documentScope).toBeUndefined()
    expect(request.customInstruction).toBe('Regenerate override.')
    expect(request).not.toHaveProperty('persona_id')
  })

  it('accepts at most ten attachments in one message and shows the remaining allowance', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockImplementation(async (file: File) => ({
      ...attachment,
      id: `att-${file.name}`,
      name: file.name,
    }))
    render(<ChatInterface {...defaultProps} />)

    const files = Array.from(
      { length: 11 },
      (_, index) => new File(['x'], `file-${index + 1}.txt`, { type: 'text/plain' }),
    )
    await user.upload(screen.getByTestId('chat-attachment-input'), files)

    await waitFor(() => expect(screen.getAllByTestId('pending-attachment')).toHaveLength(10))
    expect(apiService.uploadChatAttachment).toHaveBeenCalledTimes(10)
    expect(screen.getByTestId('attachment-allowance')).toHaveTextContent('0/10 remaining')
    expect(await screen.findByRole('alert')).toHaveTextContent('You can attach at most {{count}} files per message.')
  })

  it('keeps the truncated flag from the final stream event on the saved reply', async () => {
    const user = userEvent.setup()
    vi.mocked(followTurn).mockResolvedValueOnce(
      settled({ meta: { sources: [{ kind: 'note', id: 'n', label: 'Note X' }], truncated: true } }),
    )

    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Long context question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(await screen.findByTestId('message-truncated')).toHaveTextContent('truncated')
    expect(screen.getByTestId('message-source')).toHaveTextContent('Note X')
  })

  it('keeps the output limit flag from the final stream event on the saved reply', async () => {
    const user = userEvent.setup()
    vi.mocked(followTurn).mockResolvedValueOnce(settled({ content: 'Partial answer', outputTruncated: true }))

    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'A long question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(await screen.findByTestId('message-output-truncated')).toHaveTextContent('incomplete')
    expect(screen.getByText('Partial answer')).toBeVisible()
  })

  it('fails an empty reply that used the whole limit on thinking and offers Retry', async () => {
    const user = userEvent.setup()
    vi.mocked(followTurn).mockResolvedValueOnce(
      settled({
        status: 'failed',
        content: '',
        outputTruncated: true,
        error:
          'The model used the whole output limit thinking and wrote no visible reply. Pick a model that thinks less, or retry.',
      }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Think hard')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(
      await screen.findByText(
        'The model used the whole output limit thinking and wrote no visible reply. Pick a model that thinks less, or retry.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('fails an empty reply from a normal stop instead of saving it as a success', async () => {
    const user = userEvent.setup()
    vi.mocked(followTurn).mockResolvedValueOnce(
      settled({
        status: 'failed',
        content: '',
        error: 'The model returned an empty reply. Try again or pick another model.',
      }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Say something')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(
      await screen.findByText('The model returned an empty reply. Try again or pick another model.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('fails an empty regenerated reply that used the whole limit on thinking', async () => {
    const user = userEvent.setup()
    const summary = {
      id: 'conv-regen-empty',
      noteId: 'note-1',
      title: 'Regenerate empty',
      model: null,
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
      resourceScope: null,
      customInstruction: null,
    }
    ;(getSessionsForNote as Mock).mockResolvedValue([summary])
    ;(getSession as Mock).mockResolvedValue({
      ...summary,
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date() },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    vi.mocked(followTurn).mockResolvedValueOnce(
      settled({
        status: 'failed',
        content: '',
        outputTruncated: true,
        error:
          'The model used the whole output limit thinking and wrote no visible reply. Pick a model that thinks less, or retry.',
      }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-1" />)
    await waitFor(() => expect(screen.getByText('answer')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Regenerate' }))

    expect(
      await screen.findByText(
        'The model used the whole output limit thinking and wrote no visible reply. Pick a model that thinks less, or retry.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('removes a ready pending attachment through the delete endpoint', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(attachment)
    render(<ChatInterface {...defaultProps} />)

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    expect(screen.getByTestId('attachment-allowance')).toHaveTextContent('9/10 remaining')

    await user.click(screen.getByRole('button', { name: 'Remove attachment notes.txt' }))
    await waitFor(() => expect(apiService.deleteChatAttachment).toHaveBeenCalledWith('att-1'))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
  })

  it('retries a question the server rejected with its attachment intact', async () => {
    const user = userEvent.setup()
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(attachment)
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new ApiError('Attachment is invalid', 422, 'Unprocessable'))
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Summarize this file')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    expect(requestAt(1).turnId).toBe(requestAt().turnId)
    expect(requestAt(1).userMessage?.attachments).toEqual([attachment])
    await waitFor(() => expect(localStorage.getItem('swl_chat_unsent_v3:new/note-1')).toBeNull())
  })

  it('sends the rejected image question again without images as a sibling question', async () => {
    const user = userEvent.setup()
    const imageAttachment = { ...attachment, id: 'att-img', name: 'diagram.png', kind: 'image' as const, size: 12 }
    const rejection =
      'This model cannot read image attachments. Choose a vision-capable model or remove the images, then try again.'
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(imageAttachment)
    vi.mocked(followTurn).mockResolvedValueOnce(
      settled({ status: 'failed', content: '', error: rejection, clientError: true }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-1" />)

    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['image'], 'diagram.png', { type: 'image/png' }),
    )
    await screen.findByTestId('pending-attachment')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'What is in this image?')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(await screen.findByText(rejection)).toBeInTheDocument()
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'keep this draft')
    await user.click(screen.getByRole('button', { name: 'Send without images' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    expect(requestAt(1).userMessage).toMatchObject({
      content: 'What is in this image?',
      parentId: null,
    })
    expect(requestAt(1).userMessage?.attachments).toBeUndefined()
    expect(requestAt(1).replaceFrom).toBeUndefined()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('keep this draft')
  })

  it('rejects a turn whose image attachments exceed the total byte limit', async () => {
    const user = userEvent.setup()
    const largeImage = {
      ...attachment,
      id: 'att-img',
      name: 'large.png',
      kind: 'image' as const,
      size: 11 * 1024 * 1024,
    }
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(largeImage)
    render(<ChatInterface {...defaultProps} />)

    await user.upload(screen.getByTestId('chat-attachment-input'), [
      new File(['a'], 'one.png', { type: 'image/png' }),
      new File(['b'], 'two.png', { type: 'image/png' }),
    ])
    await waitFor(() => expect(screen.getAllByTestId('pending-attachment')).toHaveLength(2))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'Compare these images')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Total image attachment size is too large')
    expect(startSessionTurn).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('pending-attachment')).toHaveLength(2)
  })
})

describe('ChatInterface - unsent questions and recovery', () => {
  const defaultProps = {
    selection: selection(),
  }
  const conflictNotice =
    'Another window started an answer in this conversation, so your question was not sent. When that answer finishes, send it again; it will follow that answer.'
  const editConflictNotice = 'Another window started an answer in this conversation, so your question was not sent.'
  const staleRetryNotice =
    'This reply already has newer messages from another window. The conversation was reloaded and nothing was removed.'
  const activeTurn = {
    id: 'running-1',
    conversationId: 's1',
    parentId: 'q1',
    model: 'gpt-4',
    status: 'queued' as const,
  }

  function summary(id: string) {
    return { id, noteId: 'note-a', title: `Chat ${id}`, messageCount: 2, createdAt: 1, updatedAt: 2 }
  }

  function storedSession(id = 's1', extra: Record<string, unknown> = {}) {
    return {
      ...summary(id),
      model: 'gpt-4',
      messages: [
        { id: 'q1', role: 'user', content: 'question of s1', timestamp: new Date(), parentId: null },
        { id: 'a1', role: 'assistant', content: 'answer of s1', timestamp: new Date(), parentId: 'q1' },
      ],
      ...extra,
    }
  }

  function sessionNamed(id: string) {
    return storedSession(id, {
      messages: [
        { id: `q-${id}`, role: 'user', content: `question ${id}`, timestamp: new Date(), parentId: null },
        { id: `a-${id}`, role: 'assistant', content: `answer ${id}`, timestamp: new Date(), parentId: `q-${id}` },
      ],
    })
  }

  function textAttachment(id = 'att-1', name = 'notes.txt') {
    return { id, name, kind: 'text' as const, mime_type: 'text/plain', size: 5 }
  }

  function imageAttachment(id: string, name: string) {
    return { id, name, kind: 'image' as const, mime_type: 'image/png', size: 12 }
  }

  async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.type(screen.getByPlaceholderText('Ask anything...'), text)
    await user.keyboard('{Enter}')
  }

  async function ready() {
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sources/ })).toBeEnabled())
  }

  async function restoreFirstUnsent(user: ReturnType<typeof userEvent.setup>) {
    const restore = await screen.findByRole('button', { name: /^Put back in the input/ })
    await waitFor(() => expect(restore).toBeEnabled())
    await user.click(restore)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetLegacyDraftMigration()
    mockChatModels = [
      { id: 'gpt-4', name: 'GPT-4', endpoint_id: 'lab' },
      { id: 'gpt-5', name: 'GPT-5', endpoint_id: 'lab' },
    ]
    ;(getSessionsForNote as Mock).mockReset().mockResolvedValue([])
    ;(getSession as Mock).mockReset().mockResolvedValue(null)
    ;(apiService.chatAttachmentExists as Mock).mockReset().mockResolvedValue(true)
    ;(apiService.deleteChatAttachment as Mock).mockReset().mockResolvedValue(undefined)
    ;(apiService.uploadChatAttachment as Mock).mockReset()
  })

  it('keeps an unsent question with its quote and attachment across a note switch', async () => {
    const user = userEvent.setup()
    const file = textAttachment()
    const quoted = { html: '<p>Note quote</p>', text: 'Note quote' }
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(file)
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" quotedContext={quoted} />)
    await ready()
    fireEvent.click(screen.getByTestId('confirm-quote'))
    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await ask(user, 'offline question')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('swl_chat_unsent_v3:new/note-a') ?? '[]')[0]).toMatchObject({
      text: 'offline question',
      quote: quoted,
      attachments: [file],
    })

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('offline question')
    await restoreFirstUnsent(user)

    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('offline question'))
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('notes.txt')
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Note quote')
    await waitFor(() => expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument())
  })

  it('drops a missing attachment when putting an unsent question back and explains', async () => {
    const user = userEvent.setup()
    const file = textAttachment()
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(file)
    ;(apiService.chatAttachmentExists as Mock).mockResolvedValue(false)
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await ask(user, 'offline question')
    await screen.findByText('offline')
    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()

    await restoreFirstUnsent(user)

    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('offline question'))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Some attachments are no longer available and were removed.',
    )
  })

  it('removes an unsent entry once the conversation already holds the question', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'delivered question')
    await screen.findByText('offline')
    const [entry] = JSON.parse(localStorage.getItem('swl_chat_unsent_v3:new/note-a') ?? '[]')

    ;(getSession as Mock).mockImplementation(async (id: string) =>
      id === entry.conversationId
        ? {
            ...summary(entry.conversationId),
            id: entry.conversationId,
            noteId: 'note-a',
            messages: [
              { id: entry.questionId, role: 'user', content: 'delivered question', timestamp: new Date() },
            ],
          }
        : null,
    )
    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()

    await waitFor(() => expect(getSession).toHaveBeenCalledWith(entry.conversationId))
    await waitFor(() => expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument())
  })

  it('keeps a failed question and a newer draft side by side after switching notes', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'first question')
    await screen.findByText('offline')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'new draft')

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()

    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('new draft'))
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('first question')
  })

  it('sends a suggested question without the draft, quote or attachments and keeps all three', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const file = textAttachment()
    const quoted = { html: '<p>Entropy quote</p>', text: 'Entropy quote' }
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(file)
    render(<ChatInterface {...defaultProps} noteId="note-a" documentMarkdown="### Entropy" quotedContext={quoted} />)
    await ready()
    fireEvent.click(screen.getByTestId('confirm-quote'))
    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'draft D')
    const suggestion = await screen.findByRole('button', { name: 'Explain “Entropy” with an example' })
    await waitFor(() => expect(suggestion).toBeEnabled())
    await user.click(suggestion)

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'Explain “Entropy” with an example' })
    expect(requestAt().userMessage?.quotedText).toBeUndefined()
    expect(requestAt().userMessage?.attachments).toBeUndefined()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft D')
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('notes.txt')
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Entropy quote')
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  it('returns to the plain draft after sending an edit and keeps it across a reopen', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession())
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')

    await user.type(screen.getByPlaceholderText('Ask anything...'), 'draft D')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('question of s1')
    await user.clear(screen.getByPlaceholderText('Ask anything...'))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'edited question')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'edited question' })
    expect(requestAt().replaceFrom).toBeUndefined()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft D')
    expect(localStorage.getItem('swl_chat_draft_v3:conversation/s1')).toBe('draft D')
    await act(async () => {
      streams[0].emit({ content: 'edited answer' })
      streams[0].finish()
    })
    view.unmount()

    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft D'))
  })

  it('sends an unchanged edit with its original quote, image and rewriteOf', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const image = imageAttachment('att-a', 'a.png')
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', {
        messages: [
          {
            id: 'q1',
            role: 'user',
            content: 'question',
            quotedText: 'Quote A',
            attachments: [image],
            timestamp: new Date(),
            parentId: null,
          },
          {
            id: 'a1',
            role: 'assistant',
            content: 'answer',
            timestamp: new Date(),
            parentId: 'q1',
            rewriteOf: 'Original paragraph',
          },
        ],
      }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Quote A')
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('a.png')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'question', quotedText: 'Quote A' })
    expect(requestAt().userMessage?.attachments).toEqual([image])
    expect(requestAt().rewriteOf).toBe('Original paragraph')
    await act(async () => streams[0].finish({ content: 'edited answer' }))
  })

  it('sends an edited quote and new image for an edit and drops rewriteOf when the quote changes', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const imageA = imageAttachment('att-a', 'a.png')
    const imageB = imageAttachment('att-b', 'b.png')
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', {
        messages: [
          {
            id: 'q1',
            role: 'user',
            content: 'question',
            quotedText: 'Quote A',
            attachments: [imageA],
            timestamp: new Date(),
            parentId: null,
          },
          {
            id: 'a1',
            role: 'assistant',
            content: 'answer',
            timestamp: new Date(),
            parentId: 'q1',
            rewriteOf: 'Original paragraph',
          },
        ],
      }),
    )
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(imageB)
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.click(screen.getByTestId('edit-confirmed-quote'))
    await user.click(screen.getByRole('button', { name: 'Remove attachment a.png' }))
    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['image'], 'b.png', { type: 'image/png' }),
    )
    await waitFor(() => expect(screen.getByTestId('pending-attachment')).toHaveTextContent('b.png'))
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'question', quotedText: 'Confirmed edit' })
    expect(requestAt().userMessage?.attachments).toEqual([imageB])
    expect(requestAt().rewriteOf).toBeUndefined()
    await act(async () => streams[0].finish({ content: 'edited answer' }))
  })

  it('confirms a selection only for its own note and keeps each note quote separate', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const quoted = { html: '<p>Note A quote</p>', text: 'Note A quote' }
    const view = render(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quoted}
        autoConfirmQuotedContext
      />,
    )
    await ready()
    await waitFor(() => expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Note A quote'))

    view.rerender(
      <ChatInterface
        {...defaultProps}
        noteId="note-b"
        quotedContext={quoted}
        autoConfirmQuotedContext
      />,
    )
    await ready()
    expect(screen.getByTestId('quoted-context-badge')).not.toHaveTextContent('Note A quote')
    await ask(user, 'question b')
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage?.quotedText).toBeUndefined()
    await act(async () => streams[0].finish({ content: 'answer b' }))

    view.rerender(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={quoted}
        autoConfirmQuotedContext
      />,
    )
    await ready()
    await waitFor(() => expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Note A quote'))
    await ask(user, 'question a')
    await waitFor(() => expect(streams).toHaveLength(2))
    expect(requestAt(1).userMessage?.quotedText).toBe('Note A quote')
    await act(async () => streams[1].finish({ content: 'answer a' }))
  })

  it('restores a hand-edited quote after a 409 conflict and explains the queued question', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const quoted = { html: '<p>Original quote</p>', text: 'Original quote' }
    const running = () =>
      storedSession('s1', {
        messages: [{ id: 'q1', role: 'user', content: 'server question', timestamp: new Date(), parentId: null }],
        activeTurn,
      })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession()).mockResolvedValue(running())
    vi.mocked(startSessionTurn).mockRejectedValueOnce(
      new TurnActiveError(new ApiError('Busy', 409, 'Conflict'), activeTurn),
    )
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" quotedContext={quoted} />)
    await screen.findByText('answer of s1')
    fireEvent.click(screen.getByTestId('confirm-quote'))
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    fireEvent.click(screen.getByTestId('edit-confirmed-quote'))
    await ask(user, 'conflict question')

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(conflictNotice)
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('conflict question')
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Confirmed edit')
    expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument()
    expect(localStorage.getItem('swl_chat_unsent_v3:conversation/s1')).toBeNull()
    await act(async () => streams[0]?.finish({ content: 'other answer' }))
  })

  it('restores an editing conflict with the shorter notice and edit state', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const running = () =>
      storedSession('s1', {
        messages: [{ id: 'q1', role: 'user', content: 'question of s1', timestamp: new Date(), parentId: null }],
        activeTurn,
      })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession()).mockResolvedValue(running())
    vi.mocked(startSessionTurn).mockRejectedValueOnce(
      new TurnActiveError(new ApiError('Busy', 409, 'Conflict'), activeTurn),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByPlaceholderText('Ask anything...'), ' edited')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(editConflictNotice)
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('question of s1 edited')
    await act(async () => streams[0]?.finish({ content: 'other answer' }))
  })

  it('keeps a new draft untouched and lists the queued question after a 409 conflict', async () => {
    const user = userEvent.setup()
    let reject!: (error: unknown) => void
    vi.mocked(startSessionTurn).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail
        }),
    )
    const running = () =>
      storedSession('s1', {
        messages: [{ id: 'q1', role: 'user', content: 'server question', timestamp: new Date(), parentId: null }],
        activeTurn,
      })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(storedSession())
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    ;(getSession as Mock).mockResolvedValue(running())
    vi.mocked(followTurn).mockReturnValue(new Promise(() => {}))

    await ask(user, 'queued question')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'new draft')
    await act(async () => {
      reject(new TurnActiveError(new ApiError('Busy', 409, 'Conflict'), activeTurn))
    })

    expect(await screen.findByRole('alert')).toHaveTextContent(conflictNotice)
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('new draft')
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('queued question')
  })

  it('explains an unreplaceable retry and offers a new branch without replace_from', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const failedSession = storedSession('s1', {
      messages: [
        { id: 'q1', role: 'user', content: 'question', timestamp: new Date(), parentId: null },
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          parentId: 'q1',
          status: 'failed',
          error: 'Proxy error: 503',
        },
      ],
    })
    const newerSession = storedSession('s1', {
      messages: [
        ...failedSession.messages,
        { id: 'q2', role: 'user', content: 'newer question', timestamp: new Date(), parentId: 'a1' },
        { id: 'a2', role: 'assistant', content: 'newer answer', timestamp: new Date(), parentId: 'q2' },
      ],
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValueOnce(failedSession).mockResolvedValue(newerSession)
    vi.mocked(startSessionTurn).mockRejectedValueOnce(
      new ReplyNotReplaceableError(
        new ApiError('Reply cannot be replaced', 409, 'Conflict', { code: 'REPLY_NOT_REPLACEABLE' }),
      ),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('Proxy error: 503')
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent(staleRetryNotice)
    await screen.findByText('newer answer')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'draft kept')
    const again = screen.getByRole('button', { name: 'Answer again in a new branch' })
    expect(again).toBeEnabled()
    await user.click(again)

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt(1).replaceFrom).toBeUndefined()
    expect(requestAt(1).parentId).toBe('q1')
    expect(requestAt(1).userMessage).toBeUndefined()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft kept')
    await waitFor(() =>
      expect(screen.queryByText(/This reply already has newer messages from another window/)).not.toBeInTheDocument(),
    )
    await act(async () => streams[0].finish({ content: 'new branch answer' }))
  })

  it('keeps a stopped unsent question retryable with its original content', async () => {
    const user = userEvent.setup()
    let reject!: (error: unknown) => void
    vi.mocked(startSessionTurn).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'stopped question')
    await user.click(screen.getByRole('button', { name: 'Stop generating' }))
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await act(async () => {
      reject(new DOMException('The operation was aborted.', 'AbortError'))
    })
    expect(JSON.parse(localStorage.getItem('swl_chat_unsent_v3:new/note-a') ?? '[]')[0]).toMatchObject({
      text: 'stopped question',
    })

    await user.click(retry)

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    expect(requestAt(1).turnId).toBe(requestAt(0).turnId)
    expect(requestAt(1).userMessage?.content).toBe('stopped question')
  })

  it('stores the rewritten paragraph as the quote of an unsent rewrite', async () => {
    const user = userEvent.setup()
    const noteWriteback = {
      insertBelowSelection: vi.fn(async () => ({ status: 'saved' as const })),
      selectedParagraph: vi.fn(() => ({ markdown: 'The cat sat.', target: 'target-1' })),
      replaceParagraph: vi.fn(async () => ({ status: 'saved' as const })),
    }
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" noteWriteback={noteWriteback} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rewrite selected paragraph' })).toBeEnabled())
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'shorter please')
    await user.click(screen.getByRole('button', { name: 'Rewrite selected paragraph' }))
    await screen.findByText('offline')

    const [entry] = JSON.parse(localStorage.getItem('swl_chat_unsent_v3:new/note-a') ?? '[]')
    expect(entry.quote).toEqual({ text: 'The cat sat.', html: 'The cat sat.' })

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" noteWriteback={noteWriteback} />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" noteWriteback={noteWriteback} />)
    await ready()
    await restoreFirstUnsent(user)

    await waitFor(() =>
      expect((screen.getByPlaceholderText('Ask anything...') as HTMLTextAreaElement).value).toContain(
        'Rewrite the selected paragraph',
      ),
    )
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('The cat sat.')
  })

  it('keeps plain text, quote and attachments of each conversation and the new chat apart', async () => {
    const user = userEvent.setup()
    const file = textAttachment('att-a', 'a.txt')
    const quoteA = { html: '<p>Quote A</p>', text: 'Quote A' }
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValueOnce(file)
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('A'), summary('B')])
    ;(getSession as Mock).mockImplementation(async (id: string) => sessionNamed(id))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" quotedContext={quoteA} />)
    await screen.findByText('answer A')

    fireEvent.click(screen.getByTestId('confirm-quote'))
    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'a.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'draft A')

    await user.click(screen.getByTestId('select-B'))
    await screen.findByText('answer B')
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue(''))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(screen.getByTestId('quoted-context-badge')).not.toHaveTextContent('Quote A')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'draft B')

    await user.click(screen.getByTestId('new-chat'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue(''))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'draft new')

    await user.click(screen.getByTestId('select-A'))
    await screen.findByText('answer A')
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft A'))
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('a.txt')
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Quote A')

    await user.click(screen.getByTestId('select-B'))
    await screen.findByText('answer B')
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft B'))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('new-chat'))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('draft new'))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(view.container).toBeInTheDocument()
  })

  it('keeps an edit draft with its image after switching conversations and never deletes the borrowed file', async () => {
    const user = userEvent.setup()
    const original = imageAttachment('att-orig', 'orig.png')
    const sessionA = storedSession('A', {
      messages: [
        {
          id: 'q1',
          role: 'user',
          content: 'question A',
          attachments: [original],
          timestamp: new Date(),
          parentId: null,
        },
        { id: 'a1', role: 'assistant', content: 'answer A', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    const sessionB = storedSession('B', {
      messages: [
        { id: 'qb', role: 'user', content: 'question B', timestamp: new Date(), parentId: null },
        { id: 'ab', role: 'assistant', content: 'answer B', timestamp: new Date(), parentId: 'qb' },
      ],
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('A'), summary('B')])
    ;(getSession as Mock).mockImplementation(async (id: string) => (id === 'A' ? sessionA : sessionB))
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer A')

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('orig.png')
    await user.clear(screen.getByPlaceholderText('Ask anything...'))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'edited A')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    expect(await screen.findByText('offline')).toBeInTheDocument()
    expect(readUnsent('conversation/A')[0]).toMatchObject({ text: 'edited A', editOf: 'q1' })

    await user.click(screen.getByTestId('select-B'))
    await screen.findByText('answer B')
    expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument()
    expect(screen.queryByText('Editing message')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')

    await user.click(screen.getByTestId('select-A'))
    await screen.findByText('answer A')
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('edited A')
    await restoreFirstUnsent(user)
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('edited A'))
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByTestId('pending-attachment')).toHaveTextContent('orig.png')

    await user.click(screen.getByRole('button', { name: 'Remove attachment orig.png' }))
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(apiService.deleteChatAttachment).not.toHaveBeenCalled()
  })

  it('keeps an empty-course unsent question across notes and removes only the delivered entry', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} />)
    await ready()
    await ask(user, 'course question')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    const [first] = readUnsent('new/')
    expect(first).toMatchObject({ text: 'course question' })
    act(() => {
      saveUnsent('new/', {
        turnId: 't-other',
        questionId: 'q-other',
        conversationId: 'conv-other',
        text: 'another stuck question',
        quote: null,
        attachments: [],
        savedAt: first.savedAt + 1000,
      })
    })
    expect(readUnsent('new/')).toHaveLength(2)

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument()
    view.rerender(<ChatInterface {...defaultProps} />)
    await ready()
    await waitFor(() => expect(screen.getAllByTestId('unsent-question')).toHaveLength(2))
    expect(screen.getAllByTestId('unsent-question').map((item) => item.textContent)).toEqual([
      expect.stringContaining('course question'),
      expect.stringContaining('another stuck question'),
    ])

    await user.click(screen.getByRole('button', { name: /^Put back in the input: course question/ }))
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('course question'))
    expect(screen.getAllByTestId('unsent-question')).toHaveLength(1)
    expect(screen.getByTestId('unsent-question')).toHaveTextContent('another stuck question')

    await user.click(screen.getByPlaceholderText('Ask anything...'))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(readUnsent('new/')).toHaveLength(1))
    expect(readUnsent('new/')[0].turnId).toBe('t-other')
    await waitFor(() => expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument())
    await user.click(screen.getByTestId('new-chat'))
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('another stuck question')
  })

  it('stays in the new chat when its unsent question is the last content of the note', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    ;(getSessionsForNote as Mock).mockImplementation(async (noteId: string) =>
      noteId === 'note-a' ? [summary('A')] : [],
    )
    ;(getSession as Mock).mockImplementation(async () => storedSession('A'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    await user.click(screen.getByTestId('new-chat'))
    await ready()
    await ask(user, 'new chat question')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    expect(readUnsent('new/note-a')[0]).toMatchObject({ text: 'new chat question' })

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('draft'))
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('new chat question')
  })

  it('opens the conversation when the new-chat question turns out delivered', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'actually delivered')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    const [entry] = readUnsent('new/note-a')
    ;(getSession as Mock).mockImplementation(async (id: string) =>
      id === entry.conversationId
        ? {
            ...summary(entry.conversationId),
            id: entry.conversationId,
            noteId: 'note-a',
            messages: [{ id: entry.questionId, role: 'user', content: 'actually delivered', timestamp: new Date() }],
          }
        : null,
    )

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent(entry.conversationId))
    expect(await screen.findByText('actually delivered')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument())
  })

  it('keeps a follow-up typed while the first question is sending in the conversation slot', async () => {
    const user = userEvent.setup()
    let resolveFirst: () => void = () => undefined
    vi.mocked(startSessionTurn).mockImplementationOnce(
      (id, request) =>
        new Promise((resolve) => {
          resolveFirst = () => resolve(accepted(id, request))
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'first question')
    const conversationId = vi.mocked(startSessionTurn).mock.calls[0][0]
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'follow up')

    await act(async () => resolveFirst())
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent(conversationId))
    await waitFor(() => expect(readDraft(`conversation/${conversationId}`)).toBe('follow up'))
    expect(input).toHaveValue('follow up')
    expect(readDraft('new/note-a')).toBe('')
    expect(readUnsent(`conversation/${conversationId}`)).toEqual([])
  })

  it('keeps a newer new-chat draft when an earlier first question is accepted after leaving', async () => {
    const user = userEvent.setup()
    let resolveFirst: () => void = () => undefined
    vi.mocked(startSessionTurn).mockImplementationOnce(
      (id, request) =>
        new Promise((resolve) => {
          resolveFirst = () => resolve(accepted(id, request))
        }),
    )
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'first question')
    await user.click(screen.getByTestId('new-chat'))
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'next draft')

    await act(async () => resolveFirst())
    await waitFor(() => expect(readUnsent('new/note-a')).toEqual([]))
    expect(screen.getByTestId('active-session')).toHaveTextContent('draft')
    expect(input).toHaveValue('next draft')
    expect(readDraft('new/note-a')).toBe('next draft')
  })

  it('moves plain text, quote, attachments, edit and unsent content across a 404 rebuild on a note', async () => {
    const user = userEvent.setup()
    const file = textAttachment('att-move', 'move.txt')
    const quote = { html: '<p>Moved quote</p>', text: 'Moved quote' }
    const failing = storedSession('s1', {
      messages: [
        { id: 'q1', role: 'user', content: 'original', timestamp: new Date(), parentId: null },
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          timestamp: new Date(),
          parentId: 'q1',
          status: 'failed',
          error: 'Proxy error: 503',
        },
      ],
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(failing)
    let rebuiltUserQuestionId = ''
    ;(createSession as Mock).mockImplementationOnce(async (_noteId: string, first: { messages: Array<{ id: string }> }) => {
      rebuiltUserQuestionId = first.messages[0].id
      return {
        id: 'created-1',
        noteId: 'note-a',
        title: 'original',
        model: 'gpt-4',
        messages: first.messages,
        createdAt: 1,
        updatedAt: 2,
      }
    })
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new ApiError('Gone', 404, 'Not Found'))
    ;(apiService.uploadChatAttachment as Mock).mockResolvedValue(file)
    render(<ChatInterface {...defaultProps} noteId="note-a" quotedContext={quote} />)
    await screen.findByText('Proxy error: 503')
    fireEvent.click(screen.getByTestId('confirm-quote'))
    await user.upload(
      screen.getByTestId('chat-attachment-input'),
      new File(['hello'], 'move.txt', { type: 'text/plain' }),
    )
    await screen.findByTestId('pending-attachment')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'follow up')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.clear(screen.getByPlaceholderText('Ask anything...'))
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'edit draft')
    act(() => {
      saveUnsent('conversation/s1', {
        turnId: 't-queued',
        questionId: 'q-queued',
        conversationId: 's1',
        text: 'queued before rebuild',
        quote: null,
        attachments: [],
        editOf: 'q1',
        savedAt: 1,
      })
    })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent('created-1'))
    await waitFor(() => expect(readDraft('conversation/created-1')).toBe('follow up'))
    expect(readQuote('conversation/created-1')).toEqual(quote)
    expect(readDraftAttachments('conversation/created-1')).toEqual([file])
    await waitFor(() => {
      expect(rebuiltUserQuestionId).not.toBe('')
      expect(readUnsent('conversation/created-1')).toEqual([
        expect.objectContaining({
          turnId: 't-queued',
          conversationId: 'created-1',
          editOf: rebuiltUserQuestionId,
        }),
      ])
    })
    await waitFor(() =>
      expect(readEditDraft('conversation/created-1')).toMatchObject({
        conversationId: 'created-1',
        messageId: rebuiltUserQuestionId,
        text: 'edit draft',
      }),
    )
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('edit draft')
    expect(readDraft('conversation/s1')).toBe('')
    expect(readQuote('conversation/s1')).toBeNull()
    expect(readDraftAttachments('conversation/s1')).toEqual([])
    expect(readEditDraft('conversation/s1')).toBeNull()
    expect(readUnsent('conversation/s1')).toEqual([])
  })

  it('carries text typed during history load into the opened conversation and stores its old draft', async () => {
    const user = userEvent.setup()
    let finishLoading: (list: ReturnType<typeof summary>[]) => void = () => undefined
    ;(getSessionsForNote as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLoading = resolve
        }),
    )
    ;(getSession as Mock).mockResolvedValue(sessionNamed('s1'))
    writeDraft('conversation/s1', 'old session draft')
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'typed during load')
    await act(async () => finishLoading([summary('s1')]))
    await screen.findByText('answer s1')
    await waitFor(() => expect(input).toHaveValue('typed during load'))
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('old session draft')
    expect(readDraft('conversation/s1')).toBe('typed during load')
    expect(readUnsent('conversation/s1')[0]).toMatchObject({
      conversationId: 's1',
      text: 'old session draft',
    })
    expect(readDraft('new/note-a')).toBe('')

    await user.keyboard('{Enter}')
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(1))
    expect(vi.mocked(startSessionTurn).mock.calls[0][0]).toBe('s1')
    expect(requestAt().userMessage?.content).toBe('typed during load')
  })

  it('keeps the edited Q1 and plain draft when switching to edit Q2 and across a reload', async () => {
    const user = userEvent.setup()
    const session = storedSession('s1', {
      messages: [
        { id: 'q1', role: 'user', content: 'question q1', timestamp: new Date(), parentId: null },
        { id: 'a1', role: 'assistant', content: 'answer q1', timestamp: new Date(), parentId: 'q1' },
        { id: 'q2', role: 'user', content: 'question q2', timestamp: new Date(), parentId: 'a1' },
        { id: 'a2', role: 'assistant', content: 'answer q2', timestamp: new Date(), parentId: 'q2' },
      ],
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(session)
    const first = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer q2')
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'plain draft')
    await user.click(within(screen.getByText('question q1').closest('[data-testid="message-user"]') as HTMLElement).getByRole('button', { name: 'Edit' }))
    await user.clear(input)
    await user.type(input, 'edited q1')
    await user.click(within(screen.getByText('question q2').closest('[data-testid="message-user"]') as HTMLElement).getByRole('button', { name: 'Edit' }))

    expect(input).toHaveValue('question q2')
    expect(readDraft('conversation/s1')).toBe('plain draft')
    expect(readEditDraft('conversation/s1')).toMatchObject({ messageId: 'q2', text: 'question q2' })
    expect(readUnsent('conversation/s1')).toEqual([
      expect.objectContaining({ text: 'edited q1', editOf: 'q1' }),
    ])

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(input).toHaveValue('plain draft')
    expect(readEditDraft('conversation/s1')).toBeNull()
    expect(readUnsent('conversation/s1')).toHaveLength(1)

    first.unmount()
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer q2')
    const restoredInput = screen.getByPlaceholderText('Ask anything...')
    await waitFor(() => expect(restoredInput).toHaveValue('plain draft'))
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('edited q1')
    await restoreFirstUnsent(user)
    await waitFor(() => expect(restoredInput).toHaveValue('edited q1'))
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(readDraft('conversation/s1')).toBe('plain draft')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(restoredInput).toHaveValue('plain draft')
  })

  it('stops restoring an unsent question when the slot changed during the check', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'slow restore')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    const [entry] = readUnsent('new/note-a')
    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()

    let resolveCheck: (session: unknown) => void = () => undefined
    ;(getSession as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve
        }),
    )
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await restoreFirstUnsent(user)
    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    await act(async () => resolveCheck(null))

    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('')
    expect(readUnsent('new/note-a')).toHaveLength(1)
    expect(readUnsent('new/note-a')[0].turnId).toBe(entry.turnId)
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('slow restore')
  })

  it('explains a missing attachment when restoring an edit draft', async () => {
    const file = imageAttachment('att-gone', 'gone.png')
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession('s1'))
    ;(apiService.chatAttachmentExists as Mock).mockResolvedValue(false)
    writeEditDraft('conversation/s1', {
      conversationId: 's1',
      messageId: 'q1',
      text: 'edited question',
      quote: null,
      attachments: [file],
    })
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some attachments are no longer available and were removed.',
    )
    expect(screen.getByText('Editing message')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('edited question')
    expect(screen.queryByTestId('pending-attachment')).not.toBeInTheDocument()
    expect(apiService.deleteChatAttachment).not.toHaveBeenCalled()
  })

  it('keeps an edited question quote when a new selection popup is dismissed', async () => {
    const user = userEvent.setup()
    const session = storedSession('s1', {
      messages: [
        {
          id: 'q1',
          role: 'user',
          content: 'old question',
          quotedText: 'Old quote',
          timestamp: new Date(),
          parentId: null,
        },
        { id: 'a1', role: 'assistant', content: 'answer', timestamp: new Date(), parentId: 'q1' },
      ],
    })
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(session)
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Old quote')

    view.rerender(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedContext={{ html: '<p>New selection</p>', text: 'New selection' }}
      />,
    )
    expect(screen.getByTestId('quoted-context-popup')).toBeInTheDocument()
    await user.click(screen.getByTestId('dismiss-quote'))
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" quotedContext={null} />)

    expect(screen.queryByTestId('quoted-context-popup')).not.toBeInTheDocument()
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Old quote')
  })

  it('turns an edit draft of a failed new-chat question into an unsent entry after switching notes', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'first question')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.clear(input)
    await user.type(input, 'edited first')
    expect(readEditDraft('new/note-a')).toMatchObject({ conversationId: '', text: 'edited first' })

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()

    const entries = await screen.findAllByTestId('unsent-question')
    expect(entries.map((entry) => entry.textContent)).toContainEqual(expect.stringContaining('edited first'))
    expect(screen.queryByText('Editing message')).not.toBeInTheDocument()
    expect(readEditDraft('new/note-a')).toBeNull()
    expect(readUnsent('new/note-a').find((entry) => entry.text === 'edited first')).toMatchObject({
      text: 'edited first',
      conversationId: '',
    })
  })

  it('leaves the edit state and turns the edit draft into an entry when New Chat is clicked', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'first question')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'plain D')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.clear(input)
    await user.type(input, 'edited E')

    await user.click(screen.getByTestId('new-chat'))

    await waitFor(() => expect(input).toHaveValue('plain D'))
    expect(screen.queryByText('Editing message')).not.toBeInTheDocument()
    const entries = await screen.findAllByTestId('unsent-question')
    expect(entries.map((entry) => entry.textContent)).toContainEqual(expect.stringContaining('edited E'))
    expect(readEditDraft('new/note-a')).toBeNull()
    expect(readUnsent('new/note-a').find((entry) => entry.text === 'edited E')).toMatchObject({
      text: 'edited E',
      conversationId: '',
    })
  })

  it('moves a draft saved as an entry into the accepted conversation of a new chat', async () => {
    const user = userEvent.setup()
    vi.mocked(startSessionTurn).mockRejectedValueOnce(new Error('offline'))
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'P')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    const input = screen.getByPlaceholderText('Ask anything...')
    await user.type(input, 'D')
    await restoreFirstUnsent(user)
    await waitFor(() => expect(input).toHaveValue('P'))
    await waitFor(() => expect(readUnsent('new/note-a')).toHaveLength(1))
    expect(readUnsent('new/note-a')[0]).toMatchObject({ text: 'D', conversationId: '' })
    expect(getSession).not.toHaveBeenCalledWith('')

    await user.click(input)
    await user.keyboard('{Enter}')
    const conversationId = vi.mocked(startSessionTurn).mock.calls[1][0]
    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent(conversationId))
    await waitFor(() => expect(readUnsent(`conversation/${conversationId}`)).toHaveLength(1))
    expect(readUnsent(`conversation/${conversationId}`)[0]).toMatchObject({ text: 'D', conversationId })
    expect(readUnsent('new/note-a')).toEqual([])
    expect(getSession).not.toHaveBeenCalledWith('')
  })

  it('keeps and restores an unsent entry with an empty conversation id without checking the server', async () => {
    const user = userEvent.setup()
    act(() => {
      saveUnsent('new/note-a', {
        turnId: 't-empty',
        questionId: 'q-empty',
        conversationId: '',
        text: 'saved elsewhere',
        quote: null,
        attachments: [],
        savedAt: 1,
      })
    })
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('saved elsewhere')
    expect(getSession).not.toHaveBeenCalled()
    await restoreFirstUnsent(user)
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('saved elsewhere'))
    expect(getSession).not.toHaveBeenCalled()
  })

  it('resumes an edit draft in a conversation slot with that conversation id', async () => {
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(storedSession('s1'))
    writeEditDraft('conversation/s1', {
      conversationId: 'another-conversation',
      messageId: 'q1',
      text: 'edited question',
      quote: null,
      attachments: [],
    })
    render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await screen.findByText('answer of s1')
    expect(await screen.findByText('Editing message')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('edited question')
    expect(readEditDraft('conversation/s1')).toMatchObject({ conversationId: 's1', text: 'edited question' })
  })

  it('opens the delivered first question conversation when the reader returns to the empty new chat', async () => {
    const user = userEvent.setup()
    let resolveFirst: () => void = () => undefined
    vi.mocked(startSessionTurn).mockImplementationOnce(
      (id, request) =>
        new Promise((resolve) => {
          resolveFirst = () => resolve(accepted(id, request))
        }),
    )
    const view = render(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    await ask(user, 'first question')
    const conversationId = vi.mocked(startSessionTurn).mock.calls[0][0]

    view.rerender(<ChatInterface {...defaultProps} noteId="note-b" />)
    await ready()
    view.rerender(<ChatInterface {...defaultProps} noteId="note-a" />)
    await ready()
    expect(screen.getByTestId('active-session')).toHaveTextContent('draft')
    expect(await screen.findByTestId('unsent-question')).toHaveTextContent('first question')

    ;(getSession as Mock).mockImplementation(async (id: string) =>
      id === conversationId
        ? {
            ...summary(conversationId),
            noteId: 'note-a',
            messages: [{ id: 'q-delivered', role: 'user', content: 'first question', timestamp: new Date() }],
          }
        : null,
    )
    await act(async () => resolveFirst())

    await waitFor(() => expect(screen.getByTestId('active-session')).toHaveTextContent(conversationId))
    expect(await screen.findByText('first question')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('unsent-question')).not.toBeInTheDocument())
  })

  it('sends the quote loaded for a detached conversation', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    const quote = { html: '<p>Detached quote</p>', text: 'Detached quote' }
    writeQuote('conversation/conv-detached', quote)
    ;(getSessionsForNote as Mock).mockResolvedValue([])
    ;(getSession as Mock).mockResolvedValue({
      ...summary('conv-detached'),
      noteId: 'other-note',
      messages: [{ id: 'q-old', role: 'user', content: 'old question', timestamp: new Date(), parentId: null }],
    })
    render(
      <ChatInterface {...defaultProps} noteId="note-a" openSession={{ sessionId: 'conv-detached', nonce: 1 }} />,
    )
    await screen.findByText('old question')
    expect(screen.getByTestId('quoted-context-badge')).toHaveTextContent('Detached quote')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'follow up')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage).toMatchObject({ content: 'follow up', quotedText: 'Detached quote' })
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  it('excludes the open note legacy quote from a detached conversation', async () => {
    const user = userEvent.setup()
    const streams = controlledStreams()
    ;(getSession as Mock).mockResolvedValue({
      ...summary('conv-detached'),
      noteId: 'other-note',
      messages: [{ id: 'q-old', role: 'user', content: 'old question', timestamp: new Date(), parentId: null }],
    })
    render(
      <ChatInterface
        {...defaultProps}
        noteId="note-a"
        quotedText="Selected paragraph"
        openSession={{ sessionId: 'conv-detached', nonce: 1 }}
      />,
    )
    await screen.findByText('old question')
    await user.type(screen.getByPlaceholderText('Ask anything...'), 'follow up')
    await user.click(screen.getByRole('button', { name: 'Send message' }))

    await waitFor(() => expect(streams).toHaveLength(1))
    expect(requestAt().userMessage?.quotedText).toBeUndefined()
    await act(async () => streams[0].finish({ content: 'answer' }))
  })

  function catalogWithAgent() {
    return [
      catalogSource('openai', ['gpt-4']),
      catalogSource('agent:claude', [{ id: 'claude-sonnet', thinking_options: ['low', 'high'] }], {
        kind: 'agent',
        provider_id: 'claude',
        driver: '',
      }),
    ]
  }

  async function selectAgentHigh(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByTestId('pick-agent'))
    await user.click(screen.getByRole('button', { name: /^Thinking:/ }))
    await user.click(await screen.findByRole('menuitemradio', { name: 'High' }))
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'agent:claude')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')
  }

  function failed503(): ApiError {
    return new ApiError('offline', 503, 'Service Unavailable')
  }

  it('sends a rejected new-chat question from the source it was written with after a reload', async () => {
    mockCatalogSources = catalogWithAgent()
    mockChatModels = []
    vi.mocked(startSessionTurn).mockRejectedValueOnce(failed503())
    const user = userEvent.setup()
    const initial = { model: 'gpt-4', provider: 'openai', thinking: '' }
    const view = render(<SelectionHost initial={initial} noteId="note-a" />)
    await ready()
    await selectAgentHigh(user)
    await ask(user, 'agent question')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    expect(readUnsent('new/note-a')[0].source).toEqual({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })
    view.unmount()

    const reloaded = render(<SelectionHost initial={initial} noteId="note-a" />)
    await ready()
    await restoreFirstUnsent(user)
    const input = screen.getByPlaceholderText('Ask anything...')
    await waitFor(() => expect(input).toHaveValue('agent question'))
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'agent:claude')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')

    await user.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    expect(requestAt(1)).toMatchObject({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
      userMessage: { content: 'agent question' },
    })
    const endpointCalls = vi.mocked(startSessionTurn).mock.calls.filter(([, request]) => request.provider === 'openai')
    expect(endpointCalls).toHaveLength(0)
    reloaded.unmount()
  })

  it('retries a rejected submission with the same source and turn id', async () => {
    mockCatalogSources = catalogWithAgent()
    mockChatModels = []
    vi.mocked(startSessionTurn).mockRejectedValueOnce(failed503())
    const user = userEvent.setup()
    const initial = { model: 'claude-sonnet', provider: 'agent:claude', thinking: 'high' }
    render(<SelectionHost initial={initial} noteId="note-a" />)
    await ready()
    await ask(user, 'retry me')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    expect(requestAt(0)).toMatchObject({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })

    expect(readUnsent('new/note-a')[0].source).toEqual({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    expect(requestAt(1)).toMatchObject({
      turnId: requestAt(0).turnId,
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })
  })

  it('retries a rejected submission from a source chosen after the failure', async () => {
    mockCatalogSources = catalogWithAgent()
    mockChatModels = []
    vi.mocked(startSessionTurn).mockRejectedValueOnce(failed503())
    const user = userEvent.setup()
    const initial = { model: 'gpt-4', provider: 'openai', thinking: '' }
    render(<SelectionHost initial={initial} noteId="note-a" />)
    await ready()
    await ask(user, 'switch source')
    expect(await screen.findByText('offline')).toBeInTheDocument()
    const turnId = requestAt(0).turnId

    await selectAgentHigh(user)
    expect(readUnsent('new/note-a')[0].source).toEqual({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(2))
    expect(requestAt(1)).toMatchObject({
      turnId,
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })
  })

  it('retries a failed answer of a saved conversation from its saved source', async () => {
    mockCatalogSources = catalogWithAgent()
    mockChatModels = []
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', {
        model: 'claude-sonnet',
        provider: 'agent:claude',
        thinking: 'high',
        messages: [
          { id: 'q1', role: 'user', content: 'question of s1', timestamp: new Date(), parentId: null },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            timestamp: new Date(),
            parentId: 'q1',
            status: 'failed',
            error: 'Proxy error: 503',
          },
        ],
      }),
    )
    const user = userEvent.setup()
    render(
      <SelectionHost
        initial={{ model: 'gpt-4', provider: 'openai', thinking: '' }}
        noteId="note-a"
      />,
    )
    await screen.findByText('question of s1')
    await waitFor(() =>
      expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'agent:claude'),
    )
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')
    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(startSessionTurn).toHaveBeenCalledTimes(1))
    expect(requestAt(0)).toMatchObject({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })
    const endpointCalls = vi.mocked(startSessionTurn).mock.calls.filter(([, request]) => request.provider === 'openai')
    expect(endpointCalls).toHaveLength(0)
  })

  it('puts an unsent question back with its own source over the conversation source', async () => {
    mockCatalogSources = catalogWithAgent()
    mockChatModels = []
    ;(getSessionsForNote as Mock).mockResolvedValue([summary('s1')])
    ;(getSession as Mock).mockResolvedValue(
      storedSession('s1', { model: 'gpt-4', provider: 'openai', thinking: '' }),
    )
    saveUnsent('conversation/s1', {
      turnId: 'turn-source',
      questionId: 'q-unsent',
      conversationId: 's1',
      text: 'queued with agent',
      quote: null,
      attachments: [],
      source: { model: 'claude-sonnet', provider: 'agent:claude', thinking: 'high' },
      savedAt: 1,
    })
    const user = userEvent.setup()
    render(
      <SelectionHost
        initial={{ model: 'gpt-4', provider: 'openai', thinking: '' }}
        noteId="note-a"
      />,
    )
    await screen.findByText('answer of s1')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'openai')

    await restoreFirstUnsent(user)
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('queued with agent'))
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'agent:claude')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')
  })

  it('keeps an unavailable source of an unsent question and blocks sending', async () => {
    mockCatalogSources = [catalogSource('openai', ['gpt-4'])]
    mockChatModels = []
    saveUnsent('new/note-a', {
      turnId: 'turn-missing',
      questionId: 'q-missing',
      conversationId: '',
      text: 'from a removed agent',
      quote: null,
      attachments: [],
      source: { model: 'retired-model', provider: 'gone', thinking: 'high' },
      savedAt: 1,
    })
    const user = userEvent.setup()
    render(
      <SelectionHost
        initial={{ model: 'gpt-4', provider: 'openai', thinking: '' }}
        noteId="note-a"
      />,
    )
    await ready()
    await restoreFirstUnsent(user)
    await waitFor(() => expect(screen.getByPlaceholderText('Ask anything...')).toHaveValue('from a removed agent'))
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-provider', 'gone')
    expect(screen.getByTestId('selected-model')).toHaveAttribute('data-thinking', 'high')
    expect(screen.getByRole('alert')).toHaveTextContent('Source removed · Choose another model.')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  })
})
