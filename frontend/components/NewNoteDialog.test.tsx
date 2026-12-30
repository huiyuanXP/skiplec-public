import { useState } from 'react'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { __resetAvailableModelsCache } from './UserModelSelector'
import type { NewNoteDialog as NewNoteDialogComponent } from './NewNoteDialog'
import type { TranscriptionSettingsResponse } from '../services/api'

vi.hoisted(() => vi.stubEnv('VITE_AUTH_MODE', 'local'))

const i18nState = vi.hoisted(() => ({ language: 'en' }))

let mockIsAdmin = false
let mockLocalAuthMode = true
let mockTranscriptionResponse: TranscriptionSettingsResponse = { settings: null, issue: null }
const mockGetTranscriptionSettings = vi.fn(() => Promise.resolve(mockTranscriptionResponse))
let mockSelectedModels = ['gpt-4']
let mockAvailableModels = [
  { id: 'gpt-4', name: 'GPT-4' },
  { id: 'gpt-3.5-turbo', name: 'GPT-3.5 Turbo' },
]
let mockExtraChatModels: { id: string; name: string; endpoint_id: string }[] = []
const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<
      string,
      { profile_id?: string | null; profile_name?: string | null; endpoint_id: string; model: string; source: string; invalidated: null }
    > | null
    loading?: boolean
    error?: string | null
    savingPurpose?: null
    refreshDefaults?: () => Promise<void>
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))

let mockAvailableModelsByPurpose = {
  note_generation: [{ id: 'gpt-4', name: 'GPT-4' }],
  parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
  slide_parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
  lecture_parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
}

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options[name] ?? ''))
        : key,
    i18n: { language: i18nState.language },
  }),
}))

// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lucide-react')>()),
  X: () => <span data-testid="x-icon" />,
}))

// Mock AuthContext
vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockLocalAuthMode
  },
  useAuth: () => ({
    isAdmin: mockIsAdmin,
    user: { username: 'testuser' },
  }),
}))

let mockBalance = 1000
vi.mock('../contexts/TokenContext', () => ({
  useToken: () => ({
    balance: mockBalance,
    loading: false,
    error: null,
    refreshBalance: vi.fn(),
  }),
}))

// Mock EndpointConfigContext
vi.mock('../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    configStatus: 'ready',
    config: {
      selectedModels: mockSelectedModels,
    },
    activeEndpoint: { endpoint_id: 'studio', display_name: 'Studio' },
    endpoints: [
      { endpoint_id: 'studio', display_name: 'Studio' },
      ...mockExtraChatModels.map((model) => ({ endpoint_id: model.endpoint_id, display_name: model.endpoint_id })),
    ],
    availableModels: mockAvailableModels,
    chatModels: [
      ...mockAvailableModels
        .filter((model) => mockSelectedModels.includes(model.id))
        .map((model) => ({ ...model, endpoint_id: 'studio' })),
      ...mockExtraChatModels,
    ],
  }),
}))

vi.mock('../services/api', () => ({
  apiService: {
    getAvailableModels: () => Promise.resolve(mockAvailableModelsByPurpose),
    getTranscriptionSettings: () => mockGetTranscriptionSettings(),
  },
}))

vi.mock('../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))

vi.mock('../lib/noteFilePreview', () => ({
  loadNoteFilePreview: vi.fn().mockResolvedValue(null),
}))

beforeEach(__resetAvailableModelsCache)

describe('NewNoteDialog', () => {
  let NewNoteDialog: typeof NewNoteDialogComponent
  const mockOnClose = vi.fn()
  const mockOnSubmit = vi.fn()

  beforeAll(async () => {
    ;({ NewNoteDialog } = await import('./NewNoteDialog'))
  })

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    i18nState.language = 'en'
    mockIsAdmin = false
    mockLocalAuthMode = true
    mockTranscriptionResponse = { settings: null, issue: null }
    mockSelectedModels = ['gpt-4']
    mockAvailableModels = [
      { id: 'gpt-4', name: 'GPT-4' },
      { id: 'gpt-3.5-turbo', name: 'GPT-3.5 Turbo' },
    ]
    mockAvailableModelsByPurpose = {
      note_generation: [{ id: 'gpt-4', name: 'GPT-4' }],
      parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
      slide_parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
      lecture_parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
    }
    modelDefaultsState.current = null
    mockExtraChatModels = []
  })

  it('shows the topic a note starts from', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} topic="Eigenvalue" />)
    expect(screen.getByTestId('new-note-topic')).toHaveTextContent('New note about: Eigenvalue')
  })

  it.each([
    { topic: 'Eigenvalue', sent: { topic: 'Eigenvalue' } },
    { topic: undefined, sent: {} },
  ])('submits the topic it shows ($topic) with the files', async ({ topic, sent }) => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} topic={topic} />)
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(screen.getByRole('button', { name: 'Generate Note' }))

    expect(mockOnSubmit).toHaveBeenCalledTimes(1)
    const [options] = mockOnSubmit.mock.calls[0]
    expect('topic' in options).toBe('topic' in sent)
    expect(options).toMatchObject(sent)
  })

  it('opens with the note generation default model', async () => {
    mockSelectedModels = ['gpt-4', 'gpt-3.5-turbo']
    mockAvailableModelsByPurpose = {
      ...mockAvailableModelsByPurpose,
      note_generation: [
        { id: 'gpt-4', name: 'GPT-4' },
        { id: 'gpt-3.5-turbo', name: 'GPT-3.5 Turbo' },
      ],
    }
    modelDefaultsState.current = {
      defaults: {
        note_generation: {
          endpoint_id: 'studio',
          model: 'gpt-3.5-turbo',
          source: 'saved',
          invalidated: null,
        },
      },
      saveDefault: vi.fn(),
    }

    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const selector = screen.getByRole('button', { name: 'note_generation model' })
    await waitFor(() => expect(selector).toHaveTextContent('GPT-3.5 Turbo'))
    expect(modelDefaultsState.current.saveDefault).not.toHaveBeenCalled()
  })

  function setExternalAgentDefault() {
    modelDefaultsState.current = {
      defaults: {
        note_generation: {
          profile_id: 'p-codex',
          profile_name: 'Codex Fast',
          endpoint_id: 'agent:codex',
          model: 'gpt-5-codex',
          source: 'saved',
          invalidated: null,
        },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
  }

  it('submits an external Agent default model with its agent source as provider', async () => {
    setExternalAgentDefault()
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())
    expect(screen.getByRole('button', { name: 'note_generation model' })).toHaveTextContent('gpt-5-codex')
    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ noteModel: 'gpt-5-codex', noteProvider: 'agent:codex' }),
    )
  })

  it('waits for the default note model, then submits it from another endpoint outside the note model list', async () => {
    mockSelectedModels = ['listed-model']
    mockAvailableModels = [{ id: 'listed-model', name: 'Listed Model' }]
    mockExtraChatModels = [{ id: 'server-default', name: 'Server Default', endpoint_id: 'other' }]
    mockAvailableModelsByPurpose = {
      note_generation: [{ id: 'listed-model', name: 'Listed Model' }],
      parsing: [{ id: 'listed-model', name: 'Listed Model' }],
      slide_parsing: [{ id: 'listed-model', name: 'Listed Model' }],
      lecture_parsing: [{ id: 'listed-model', name: 'Listed Model' }],
    }
    const refreshDefaults = vi.fn()
    modelDefaultsState.current = {
      defaults: null,
      loading: true,
      error: null,
      savingPurpose: null,
      refreshDefaults,
      saveDefault: vi.fn(),
    }
    const user = userEvent.setup()
    const { rerender } = render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    expect(generateButton).toBeDisabled()

    modelDefaultsState.current = {
      defaults: {
        note_generation: { endpoint_id: 'other', model: 'server-default', source: 'saved', invalidated: null },
      },
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults,
      saveDefault: vi.fn(),
    }
    rerender(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    await waitFor(() => expect(generateButton).toBeEnabled())
    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ noteModel: 'server-default', noteProvider: 'other' }),
    )
  })

  it('explains a failed default model read, keeps the file through Retry and submits the loaded default', async () => {
    mockSelectedModels = ['listed-model']
    mockAvailableModels = [{ id: 'listed-model', name: 'Listed Model' }]
    mockAvailableModelsByPurpose = {
      note_generation: [{ id: 'listed-model', name: 'Listed Model' }],
      parsing: [{ id: 'listed-model', name: 'Listed Model' }],
      slide_parsing: [{ id: 'listed-model', name: 'Listed Model' }],
      lecture_parsing: [{ id: 'listed-model', name: 'Listed Model' }],
    }
    const refreshDefaults = vi.fn(async () => {
      modelDefaultsState.current = {
        defaults: {
          note_generation: { endpoint_id: 'studio', model: 'server-default', source: 'saved', invalidated: null },
        },
        loading: false,
        error: null,
        savingPurpose: null,
        refreshDefaults,
        saveDefault: vi.fn(),
      }
    })
    modelDefaultsState.current = {
      defaults: null,
      loading: false,
      error: 'defaults unavailable',
      savingPurpose: null,
      refreshDefaults,
      saveDefault: vi.fn(),
    }
    const user = userEvent.setup()
    const { rerender } = render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Choose a model or retry.')
    expect(screen.getByText('deck.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Generate Note' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refreshDefaults).toHaveBeenCalled()
    rerender(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())
    expect(screen.getByText('deck.pdf')).toBeInTheDocument()
    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ noteModel: 'server-default', noteProvider: 'studio' }),
    )
  })

  it('shows no topic banner without a topic', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    expect(screen.queryByTestId('new-note-topic')).not.toBeInTheDocument()
  })

  it('should not render when isOpen is false', () => {
    render(<NewNoteDialog isOpen={false} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.queryByText('Create New Note')).not.toBeInTheDocument()
  })

  it('should render when isOpen is true', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.getByRole('dialog', { name: 'Create New Note' })).toBeInTheDocument()
  })

  it('cancels with Escape, returns focus and clears the files on reopening', async () => {
    const user = userEvent.setup()
    function Launcher() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>New note</button>
          <NewNoteDialog isOpen={open} onClose={() => setOpen(false)} onSubmit={mockOnSubmit} />
        </>
      )
    }
    render(<Launcher />)
    const trigger = screen.getByRole('button', { name: 'New note' })
    await user.click(trigger)
    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    expect(screen.getByText('deck.pdf')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByText('Create New Note')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    await user.click(trigger)
    expect(screen.queryByText('deck.pdf')).not.toBeInTheDocument()
    expect(mockOnSubmit).not.toHaveBeenCalled()
  })

  it('dismisses only the model list on Escape and keeps the uploaded file', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    const trigger = screen.getByRole('button', { name: 'note_generation model' })
    await user.click(trigger)
    await user.tab()
    expect(screen.getByRole('button', { name: 'GPT-4' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('button', { name: 'GPT-4' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(screen.getByText('deck.pdf')).toBeInTheDocument()
    expect(mockOnClose).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(mockOnClose).toHaveBeenCalledOnce()
  })

  it('should render file upload sections', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.getByText('Lecture Recording')).toBeInTheDocument()
    expect(screen.getByText('Lecture Slides')).toBeInTheDocument()
  })

  it('should render language selector', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const language = screen.getByRole('combobox', { name: 'Output Language' })
    expect(language).toHaveDisplayValue('English')
    expect(within(language).getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual([
      '中文', 'English', '日本語', '한국어', 'Español', 'Français', 'Deutsch',
    ])
  })

  function ReopenableDialog() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>New note</button>
        <NewNoteDialog isOpen={open} onClose={() => setOpen(false)} onSubmit={mockOnSubmit} />
      </>
    )
  }

  it('defaults the output language to Chinese in a Chinese interface', () => {
    i18nState.language = 'zh-CN'
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.getByRole('combobox', { name: 'Output Language' })).toHaveValue('中文')
  })

  it('follows the interface language while the user has not chosen one', async () => {
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    expect(screen.getByRole('combobox', { name: 'Output Language' })).toHaveValue('English')
    await user.keyboard('{Escape}')
    i18nState.language = 'zh'
    await user.click(screen.getByRole('button', { name: 'New note' }))
    expect(screen.getByRole('combobox', { name: 'Output Language' })).toHaveValue('中文')
  })

  it('remembers the chosen output language on later opens', async () => {
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Output Language' }), 'Deutsch')
    await user.keyboard('{Escape}')
    i18nState.language = 'zh'
    await user.click(screen.getByRole('button', { name: 'New note' }))
    expect(screen.getByRole('combobox', { name: 'Output Language' })).toHaveValue('Deutsch')
  })

  it('asks a self-hosted user for the terms once and remembers the confirmation after submitting', async () => {
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    const termsCheckbox = () => screen.queryByRole('checkbox', { name: 'terms_agree_local' })
    expect(termsCheckbox()).toBeInTheDocument()

    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    const generate = () => screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(generate())
    expect(mockOnSubmit).not.toHaveBeenCalled()

    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'New note' }))
    expect(termsCheckbox()).not.toBeInTheDocument()
    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(2)
  })

  it('remembers the self-hosted terms only after the submission succeeds', async () => {
    mockOnSubmit.mockRejectedValueOnce(new Error('Storage full'))
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    const generate = () => screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(generate())

    await waitFor(() => expect(screen.getByText('Storage full')).toBeInTheDocument())
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(localStorage.getItem('skiplec.newNoteTermsAccepted')).not.toBe('true')

    await user.click(generate())
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(localStorage.getItem('skiplec.newNoteTermsAccepted')).toBe('true')
  })

  it('asks a self-hosted user again when the terms were checked before canceling', async () => {
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(localStorage.getItem('skiplec.newNoteTermsAccepted')).not.toBe('true')

    await user.click(screen.getByRole('button', { name: 'New note' }))
    const termsCheckbox = screen.getByRole('checkbox', { name: 'terms_agree_local' })
    expect(termsCheckbox).toBeVisible()
    expect(termsCheckbox).not.toBeChecked()
  })

  it('asks a hosted user for the terms on every note', async () => {
    mockLocalAuthMode = false
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    const generate = () => screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'New note' }))
    const termsCheckbox = screen.getByRole('checkbox', { name: 'terms_agree_local' })
    expect(termsCheckbox).not.toBeChecked()
    await user.upload(screen.getByLabelText('Upload presentation file'), new File(['slides'], 'deck.pdf'))
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(1)
    await user.click(termsCheckbox)
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(2)
  })

  it('should call onClose when close button is clicked', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    // Find the close button (X icon in header)
    const closeButtons = screen.getAllByRole('button')
    const headerCloseButton = closeButtons.find((btn) => btn.querySelector('[data-testid="x-icon"]'))
    if (headerCloseButton) {
      await user.click(headerCloseButton)
    }

    expect(mockOnClose).toHaveBeenCalled()
  })

  it('should call onClose when Cancel button is clicked', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    await user.click(screen.getByText('Cancel'))

    expect(mockOnClose).toHaveBeenCalled()
  })

  it('should have disabled Generate Note button initially', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const generateButton = screen.getByText('Generate Note')
    expect(generateButton).toBeDisabled()
  })

  it('keeps Generate Note disabled until the required models are ready', async () => {
    mockSelectedModels = []
    mockAvailableModels = []
    const user = userEvent.setup()
    const { rerender } = render(
      <NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    )

    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    expect(generateButton).toBeDisabled()
    expect(mockOnSubmit).not.toHaveBeenCalled()

    mockSelectedModels = ['gpt-4']
    mockAvailableModels = [{ id: 'gpt-4', name: 'GPT-4' }]
    rerender(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    await waitFor(() => expect(generateButton).toBeEnabled())
  })

  it('accepts a parsing model served by another enabled endpoint', async () => {
    mockSelectedModels = ['note-model']
    mockAvailableModels = [{ id: 'note-model', name: 'Note Model' }]
    mockExtraChatModels = [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b', endpoint_id: 'lab' }]
    mockAvailableModelsByPurpose = {
      note_generation: [{ id: 'note-model', name: 'Note Model' }],
      parsing: [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b' }],
      slide_parsing: [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b' }],
      lecture_parsing: [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b' }],
    }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())
    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({ slidesModel: 'qwen3.8:27b', slidesProvider: 'lab', noteModel: 'note-model' }))
    mockExtraChatModels = []
  })

  it('holds the parsing endpoint when a second endpoint supplies the same model', async () => {
    mockExtraChatModels = [{ id: 'lens', name: 'Lens', endpoint_id: 'scanner' }]
    mockAvailableModelsByPurpose.slide_parsing = [{ id: 'lens', name: 'Lens' }]
    const user = userEvent.setup()
    const props = { isOpen: true, onClose: mockOnClose, onSubmit: mockOnSubmit }
    const { rerender } = render(<NewNoteDialog {...props} />)
    const slides = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
    if (!slides) throw new Error('Missing slide picker')
    await user.upload(slides, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())

    mockExtraChatModels = [{ id: 'lens', name: 'Lens', endpoint_id: 'other' }]
    rerender(<NewNoteDialog {...props} />)
    expect(screen.getByText('Endpoint removed')).toBeVisible()
    expect(submit).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'slide_parsing model' }))
    await user.click(await screen.findByRole('button', { name: 'Lens' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({ slidesProvider: 'other', noteProvider: 'studio' }))
  })

  it('submits only purpose-approved parsing and note models', async () => {
    mockSelectedModels = ['parse-model', 'note-model']
    mockAvailableModels = [
      { id: 'parse-model', name: 'Parse Model' },
      { id: 'note-model', name: 'Note Model' },
    ]
    mockAvailableModelsByPurpose = {
      note_generation: [{ id: 'note-model', name: 'Note Model' }],
      parsing: [{ id: 'parse-model', name: 'Parse Model' }],
      slide_parsing: [{ id: 'parse-model', name: 'Parse Model' }],
      lecture_parsing: [{ id: 'parse-model', name: 'Parse Model' }],
    }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())
    await user.click(generateButton)

    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        slidesModel: 'parse-model',
        noteModel: 'note-model',
      }),
    )
  })

  it('selects a language directly and submits its value with the selected materials and models', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slides = new File(['slides'], 'slides.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText('Upload presentation file'), slides)
    const language = screen.getByRole('combobox', { name: 'Output Language' })
    await user.selectOptions(language, 'German (Deutsch)')
    expect(language).toHaveValue('Deutsch')
    expect(screen.getByText('slides.pdf')).toBeVisible()
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(screen.getByRole('button', { name: 'Generate Note' }))
    expect(mockOnSubmit).toHaveBeenCalledWith({
      language: 'Deutsch',
      files: [{ name: 'slides.pdf', file: slides, type: 'slides', selectedSources: ['screenshot'] }],
      slidesModel: 'gpt-4',
      slidesProvider: 'studio',
      recordingModel: undefined,
      recordingProvider: undefined,
      noteModel: 'gpt-4',
      noteProvider: 'studio',
    })
  })

  it('reviews the outline before generating unless the user chooses to generate directly, and remembers it', async () => {
    localStorage.clear()
    const user = userEvent.setup()
    const { unmount } = render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const review = screen.getByRole('checkbox', { name: /Review the outline before generating/ })
    expect(review).toBeChecked()
    await user.click(review)
    expect(review).not.toBeChecked()
    expect(localStorage.getItem('skiplec.reviewOutlineBeforeGenerating')).toBe('false')

    unmount()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    expect(screen.getByRole('checkbox', { name: /Review the outline before generating/ })).not.toBeChecked()
    localStorage.clear()
  })

  it('should render model selector for note generation', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.getByText('Note Generation Model')).toBeInTheDocument()
  })

  it('uses the user model selector even for admins', () => {
    mockIsAdmin = true

    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.getByRole('button', { name: 'note_generation model' })).toBeInTheDocument()
    expect(screen.queryByTestId('model-selector')).not.toBeInTheDocument()
  })

  it('explains supported recordings and optional subtitle formats', () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.getByText('Upload audio or video. Subtitles are optional (SRT, VTT or TXT).')).toBeInTheDocument()
  })

  it('should close when clicking overlay', async () => {
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    fireEvent.click(screen.getByRole('presentation'))
    expect(mockOnClose).toHaveBeenCalled()
  })

  it('adds and removes an optional subtitle while keeping the recording', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    expect(screen.queryByRole('checkbox', { name: /I have subtitle file/ })).not.toBeInTheDocument()
    await user.upload(screen.getByLabelText('Upload audio or video file'), new File(['video'], 'lecture.mp4', { type: 'video/mp4' }))
    const enabled = screen.getByRole('checkbox', { name: /I have subtitle file/ })
    await user.click(enabled)
    await user.upload(screen.getByLabelText('Upload subtitle file'), new File(['text'], 'captions.srt'))
    await user.click(screen.getByRole('button', { name: 'Remove: captions.srt' }))
    expect(enabled).not.toBeChecked()
    expect(screen.queryByText('captions.srt')).not.toBeInTheDocument()
    expect(screen.getByText('lecture.mp4')).toBeVisible()
  })

  it('should allow selecting multiple slide files', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    expect(slideInput).toBeTruthy()
    expect(slideInput.multiple).toBe(true)

    const firstSlide = new File(['first'], 'deck-1.pdf', { type: 'application/pdf' })
    const secondSlide = new File(['second'], 'deck-2.pdf', { type: 'application/pdf' })

    await user.upload(slideInput, firstSlide)
    await user.upload(screen.getByLabelText('Upload presentation file'), secondSlide)

    expect(screen.getByText('deck-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('deck-2.pdf')).toBeInTheDocument()
  })

  it('submits per-file selected sources for note generation', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement

    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))

    expect(screen.getByLabelText('Use transcript')).toBeChecked()
    expect(screen.getByLabelText('Use screenshots')).toBeChecked()
    expect(screen.getByLabelText('Use slide screenshots')).toBeChecked()

    await user.click(screen.getByLabelText('Use screenshots'))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(screen.getByText('Generate Note'))

    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({
            type: 'recording',
            name: 'lecture.mp4',
            selectedSources: ['transcript'],
          }),
          expect.objectContaining({
            type: 'slides',
            name: 'deck.pdf',
            selectedSources: ['screenshot'],
          }),
        ]),
      }),
    )
  })

  it('hides subtitle upload controls when transcript source is disabled', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement

    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))

    expect(screen.getByText('I have subtitle file (SRT, VTT, TXT)')).toBeInTheDocument()

    await user.click(screen.getByLabelText('Use transcript'))

    expect(screen.queryByText('I have subtitle file (SRT, VTT, TXT)')).not.toBeInTheDocument()
  })

  const unconfiguredIssue = {
    code: 'not_configured' as const,
    message: 'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.',
  }
  const coarseSettings = {
    endpoint_id: 'studio',
    model: 'whisper-large',
    language: '',
    chunk_seconds: 90,
    parallel: null,
    timestamps: 'text' as const,
  }

  it('warns when transcription is not set up, blocks a transcript recording and admits a subtitle file', async () => {
    mockTranscriptionResponse = { settings: null, issue: unconfiguredIssue }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const link = await screen.findByRole('link', { name: 'Set up transcription' })
    expect(link).toHaveAttribute('href', '/setting?section=models#transcription')
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(unconfiguredIssue.message)
    expect(alert).toHaveTextContent('You can also upload a subtitle file, or uncheck “Use transcript”.')
    expect(screen.getByRole('button', { name: 'Generate Note' })).toBeDisabled()

    await user.click(screen.getByRole('checkbox', { name: /I have subtitle file/ }))
    await user.upload(screen.getByLabelText('Upload subtitle file'), new File(['text'], 'captions.srt'))
    expect(screen.queryByText(unconfiguredIssue.message)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Set up transcription' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({ type: 'recording' }),
          expect.objectContaining({ type: 'subtitle' }),
        ]),
      }),
    )
  })

  it('allows a recording without transcription when transcription is not set up', async () => {
    mockTranscriptionResponse = { settings: null, issue: unconfiguredIssue }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    await screen.findByRole('link', { name: 'Set up transcription' })
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    expect(screen.getByRole('button', { name: 'Generate Note' })).toBeDisabled()

    await user.click(screen.getByLabelText('Use transcript'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({ type: 'recording', selectedSources: ['screenshot'] }),
        ]),
      }),
    )
  })

  it('keeps slides-only notes usable when transcription is not set up', async () => {
    mockTranscriptionResponse = { settings: null, issue: unconfiguredIssue }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    await screen.findByRole('link', { name: 'Set up transcription' })
    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        files: [expect.objectContaining({ type: 'slides' })],
      }),
    )
  })

  it('shows the coarse timing note for a text-only service with the saved chunk length', async () => {
    mockTranscriptionResponse = { settings: coarseSettings, issue: null }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    expect(
      await screen.findByText(
        'The current service returns text only, so jumps land within about 90 seconds.',
      ),
    ).toBeInTheDocument()
  })

  it('checks transcription setup again when the window regains focus', async () => {
    mockTranscriptionResponse = { settings: null, issue: unconfiguredIssue }
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    await screen.findByRole('link', { name: 'Set up transcription' })
    expect(mockGetTranscriptionSettings).toHaveBeenCalledTimes(1)

    mockTranscriptionResponse = { settings: coarseSettings, issue: null }
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'Set up transcription' })).not.toBeInTheDocument(),
    )
    expect(mockGetTranscriptionSettings).toHaveBeenCalledTimes(2)
  })

  it('blocks a transcript recording while the transcription settings check is pending', async () => {
    const pending = Promise.withResolvers<TranscriptionSettingsResponse>()
    mockGetTranscriptionSettings.mockReturnValueOnce(pending.promise)
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    expect(submit).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('Checking the transcription settings.')
    await user.click(submit)
    expect(mockOnSubmit).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve({ settings: coarseSettings, issue: null })
    })
    await waitFor(() => expect(submit).toBeEnabled())
  })

  it('blocks a failed transcription check and keeps the recording and external Agent on Retry', async () => {
    setExternalAgentDefault()
    mockGetTranscriptionSettings.mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the transcription settings.')
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    expect(screen.getByText('lecture.mp4')).toBeVisible()
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    expect(submit).toBeDisabled()
    await user.click(submit)
    expect(mockOnSubmit).not.toHaveBeenCalled()

    mockTranscriptionResponse = { settings: coarseSettings, issue: null }
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(submit).toBeEnabled())
    expect(screen.queryByText('Could not check the transcription settings.')).not.toBeInTheDocument()
    expect(screen.getByText('lecture.mp4')).toBeVisible()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        noteModel: 'gpt-5-codex',
        noteProvider: 'agent:codex',
        files: expect.arrayContaining([expect.objectContaining({ type: 'recording' })]),
      }),
    )
  })

  it('admits a subtitle file, screenshots-only recording and slides-only notes when the check fails', async () => {
    mockGetTranscriptionSettings.mockRejectedValue(new Error('offline'))
    const user = userEvent.setup()
    const view = render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    await screen.findByText('Could not check the transcription settings.')
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })

    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByRole('checkbox', { name: /I have subtitle file/ }))
    await user.upload(screen.getByLabelText('Upload subtitle file'), new File(['text'], 'captions.srt'))
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({ type: 'recording' }),
          expect.objectContaining({ type: 'subtitle' }),
        ]),
      }),
    )

    mockOnSubmit.mockClear()
    const nextRecordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(nextRecordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByLabelText('Use transcript'))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({ type: 'recording', selectedSources: ['screenshot'] }),
        ]),
      }),
    )

    mockOnSubmit.mockClear()
    const nextSlideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(nextSlideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    expect(submit).toBeEnabled()
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        files: [expect.objectContaining({ type: 'slides' })],
      }),
    )
    view.unmount()
    mockGetTranscriptionSettings.mockReset()
    mockGetTranscriptionSettings.mockImplementation(() => Promise.resolve(mockTranscriptionResponse))
  })

  it('keeps the last transcription conclusion when a focus refresh fails', async () => {
    mockTranscriptionResponse = { settings: coarseSettings, issue: null }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())

    mockGetTranscriptionSettings.mockRejectedValueOnce(new Error('offline'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(mockGetTranscriptionSettings).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(submit).toBeEnabled()
    expect(screen.queryByText('Could not check the transcription settings.')).not.toBeInTheDocument()
  })

  it('does not check transcription setup on the hosted edition', async () => {
    mockLocalAuthMode = false
    mockTranscriptionResponse = { settings: null, issue: unconfiguredIssue }
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())
    expect(screen.queryByRole('link', { name: 'Set up transcription' })).not.toBeInTheDocument()
    expect(mockGetTranscriptionSettings).not.toHaveBeenCalled()
  })

  it('should not render helper annotation copy for cost or parsing model hints', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    expect(screen.queryByText('Cost based on actual usage')).not.toBeInTheDocument()
    expect(
      screen.queryByText('Select a vision-capable model for extracting info from video frames.'),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('Select a vision-capable model (like GPT-4o) for analyzing slides.'),
    ).not.toBeInTheDocument()

    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement

    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))

    expect(screen.queryByText('Cost based on actual usage')).not.toBeInTheDocument()
    expect(
      screen.queryByText('Select a vision-capable model for extracting info from video frames.'),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('Select a vision-capable model (like GPT-4o) for analyzing slides.'),
    ).not.toBeInTheDocument()
  })
})

describe('NewNoteDialog warning dialog', () => {
  let NewNoteDialog: typeof NewNoteDialogComponent
  const mockOnClose = vi.fn()
  const mockOnSubmit = vi.fn()

  beforeAll(async () => {
    ;({ NewNoteDialog } = await import('./NewNoteDialog'))
  })

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    i18nState.language = 'en'
    mockIsAdmin = false
    mockSelectedModels = ['gpt-4']
    mockAvailableModels = [
      { id: 'gpt-4', name: 'GPT-4' },
      { id: 'gpt-3.5-turbo', name: 'GPT-3.5 Turbo' },
    ]
    mockAvailableModelsByPurpose = {
      note_generation: [{ id: 'gpt-4', name: 'GPT-4' }],
      parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
      slide_parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
      lecture_parsing: [{ id: 'gpt-4', name: 'GPT-4' }],
    }
  })

  it('keeps the draft and attached materials open when buying tokens', async () => {
    mockBalance = -1
    try {
      const user = userEvent.setup()
      render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
      const input = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
      if (!input) throw new Error('Missing slide picker')
      await user.upload(input, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
      expect(await screen.findByRole('link', { name: 'Get more' })).toHaveAttribute('target', '_blank')
    } finally {
      mockBalance = 1000
    }
  })

  it('triggers terms shake and prevents submit when terms are not accepted', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())

    await user.click(generateButton)
    expect(mockOnSubmit).not.toHaveBeenCalled()
    expect(mockOnClose).not.toHaveBeenCalled()
  })

  it('disables Generate Note while onSubmit waits and closes after it resolves', async () => {
    const pending = Promise.withResolvers<void>()
    const onSubmit = vi.fn(() => pending.promise)
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={onSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())

    await user.click(generateButton)
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(generateButton).toBeDisabled()
    expect(mockOnClose).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(mockOnClose).toHaveBeenCalledOnce())
  })

  it('keeps the dialog, files and options when onSubmit rejects and retries', async () => {
    const error = 'Could not save the open note. Save it, then try again.'
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new Error(error))
      .mockResolvedValueOnce(undefined)
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={onSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())

    await user.click(generateButton)
    expect(await screen.findByRole('alert')).toHaveTextContent(error)
    expect(screen.getByText('deck.pdf')).toBeVisible()
    expect(mockOnClose).not.toHaveBeenCalled()
    expect(generateButton).toBeEnabled()

    await user.click(generateButton)
    await waitFor(() => expect(mockOnClose).toHaveBeenCalledOnce())
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ language: 'English', noteModel: 'gpt-4', slidesModel: 'gpt-4' }),
    )
  })

  it('locks closing while onSubmit waits, then keeps the files and allows cancel or retry after it fails', async () => {
    const pending = Promise.withResolvers<void>()
    const error = 'Could not save the open note. Save it, then try again.'
    const onSubmit = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(undefined)
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={onSubmit} />)
    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())

    await user.click(generateButton)
    expect(onSubmit).toHaveBeenCalledOnce()

    const closeButton = screen.getByRole('button', { name: 'Close' })
    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    expect(closeButton).toBeDisabled()
    expect(cancelButton).toBeDisabled()
    fireEvent.click(closeButton)
    fireEvent.click(screen.getByRole('presentation'))
    await user.keyboard('{Escape}')
    fireEvent.click(cancelButton)
    expect(mockOnClose).not.toHaveBeenCalled()

    await act(async () => {
      pending.reject(new Error(error))
      await Promise.resolve()
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(error)
    expect(screen.getByText('deck.pdf')).toBeVisible()
    expect(closeButton).toBeEnabled()
    expect(cancelButton).toBeEnabled()

    await user.click(cancelButton)
    expect(mockOnClose).toHaveBeenCalledOnce()

    mockOnClose.mockClear()
    const nextSlideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(nextSlideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await waitFor(() => expect(generateButton).toBeEnabled())
    await user.click(generateButton)
    await waitFor(() => expect(mockOnClose).toHaveBeenCalledOnce())
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it('submits successfully and closes when terms are accepted with valid files', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))

    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())

    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        language: 'English',
        noteModel: 'gpt-4',
        slidesModel: 'gpt-4',
      }),
    )
    expect(mockOnClose).toHaveBeenCalled()
  })
})
