import { useState } from 'react'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import type { NewNoteDialog as NewNoteDialogComponent } from './NewNoteDialog'
import type {
  ModelCatalogSource,
  ModelDefaultEntry,
  TranscriptionSettingsResponse,
} from '../services/api'
import { createNoteFile } from '../lib/noteFiles'

vi.hoisted(() => vi.stubEnv('VITE_AUTH_MODE', 'local'))

const i18nState = vi.hoisted(() => ({ language: 'en' }))

let mockIsAdmin = false
let mockLocalAuthMode = true
let mockTranscriptionResponse: TranscriptionSettingsResponse = { settings: null, issue: null }
const mockGetTranscriptionSettings = vi.fn(() => Promise.resolve(mockTranscriptionResponse))
const catalogState = vi.hoisted(() => ({
  sources: [] as ModelCatalogSource[],
  status: 'ready' as 'loading' | 'ready' | 'failed',
  error: null as string | null,
  refresh: async () => undefined,
}))
const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<
      string,
      {
        profile_id?: string | null
        profile_name?: string | null
        endpoint_id: string
        model: string
        thinking?: string
        source: string
        invalidated: ModelDefaultEntry['invalidated']
      }
    > | null
    loading?: boolean
    error?: string | null
    savingPurpose?: null
    refreshDefaults?: () => Promise<void>
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))

function makeSource(
  source: string,
  label: string,
  kind: 'endpoint' | 'agent' = 'endpoint',
  models: { id: string; label?: string; blocked?: Record<string, { code: string; reason: string }> }[] = [
    { id: 'gpt-4', label: 'GPT-4' },
    { id: 'gpt-3.5-turbo', label: 'GPT-3.5 Turbo' },
  ],
  options: { usable?: boolean; code?: string; reason?: string; is_default?: boolean } = {},
): ModelCatalogSource {
  return {
    source,
    provider_id: kind === 'agent' ? source.slice('agent:'.length) : 'pi',
    endpoint_id: kind === 'endpoint' ? source : '',
    label,
    kind,
    driver: kind === 'endpoint' ? 'openai_chat' : '',
    is_default: options.is_default ?? false,
    usable: options.usable ?? true,
    code: options.code ?? '',
    reason: options.reason ?? '',
    models: models.map((model) => ({
      id: model.id,
      label: model.label ?? model.id,
      thinking_options: [],
      blocked: model.blocked ?? {},
    })),
  }
}

function setDefaults(
  model = 'gpt-4',
  endpoint = 'studio',
  source = 'saved',
  extra: Record<string, {
    endpoint_id: string
    model: string
    source: string
    invalidated: ModelDefaultEntry['invalidated']
    thinking?: string
  }> = {},
): void {
  modelDefaultsState.current = {
    defaults: {
      note_generation: { endpoint_id: endpoint, model, source, invalidated: null, thinking: '' },
      ...extra,
    },
    loading: false,
    error: null,
    savingPurpose: null,
    refreshDefaults: vi.fn(),
    saveDefault: vi.fn(),
  }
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
const mockRefreshBalance = vi.fn()
vi.mock('../contexts/TokenContext', () => ({
  useToken: () => ({
    balance: mockBalance,
    loading: false,
    error: null,
    refreshBalance: mockRefreshBalance,
  }),
}))

vi.mock('../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState,
  useOptionalModelCatalog: () => catalogState,
}))

vi.mock('../contexts/WorkspaceExitContext', () => ({
  useWorkspaceNavigation: () => ({ leave: (action: () => void) => action(), navigate: vi.fn() }),
}))

vi.mock('../services/api', () => ({
  apiService: {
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
    catalogState.status = 'ready'
    catalogState.sources = [makeSource('studio', 'Studio', 'endpoint', undefined, { is_default: true })]
    setDefaults()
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
    setDefaults('gpt-3.5-turbo')

    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const selector = screen.getByRole('button', { name: 'GPT-3.5 Turbo · Studio' })
    await waitFor(() => expect(selector).toHaveTextContent('GPT-3.5 Turbo'))
    expect(modelDefaultsState.current?.saveDefault).not.toHaveBeenCalled()
  })

  function setExternalAgentDefault() {
    catalogState.sources = [
      makeSource('studio', 'Studio', 'endpoint', undefined, { is_default: true }),
      makeSource('agent:codex', 'Codex', 'agent', [{ id: 'gpt-5-codex' }]),
    ]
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

  it('submits an external Agent default model with its agent source and single mode', async () => {
    setExternalAgentDefault()
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())
    expect(screen.getByRole('button', { name: 'gpt-5-codex · Codex' })).toHaveTextContent('gpt-5-codex')
    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ noteModel: 'gpt-5-codex', noteProvider: 'agent:codex', mode: 'single' }),
    )
    const [options] = mockOnSubmit.mock.calls[0]
    expect(options).not.toHaveProperty('chapterModel')
    expect(options).not.toHaveProperty('chapterProvider')
  })

  it('waits for the default note model, then submits it from another endpoint outside the note model list', async () => {
    catalogState.sources = [
      makeSource('studio', 'Studio', 'endpoint', [{ id: 'listed-model', label: 'Listed Model' }], {
        is_default: true,
      }),
      makeSource('other', 'Other', 'endpoint', [{ id: 'server-default', label: 'Server Default' }]),
    ]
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
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [
          { id: 'listed-model', label: 'Listed Model' },
          { id: 'server-default', label: 'Server Default' },
        ],
        { is_default: true },
      ),
    ]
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
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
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
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
    const trigger = screen.getAllByRole('button', { name: 'GPT-4 · Studio' }).at(-1)!
    await user.click(trigger)
    expect(screen.getByRole('option', { name: /GPT-4/ })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('option', { name: /GPT-4/ })).not.toBeInTheDocument()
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

  function ReopenableDialog({ onSubmit = mockOnSubmit }: { onSubmit?: typeof mockOnSubmit } = {}) {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>New note</button>
        <NewNoteDialog isOpen={open} onClose={() => setOpen(false)} onSubmit={onSubmit} />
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

    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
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
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(2)
  })

  it('remembers the self-hosted terms only after the submission succeeds', async () => {
    mockOnSubmit.mockRejectedValueOnce(new Error('Storage full'))
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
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
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
    const generate = () => screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generate()).toBeEnabled())
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(generate())
    expect(mockOnSubmit).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'New note' }))
    const termsCheckbox = screen.getByRole('checkbox', { name: 'terms_agree_local' })
    expect(termsCheckbox).not.toBeChecked()
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), new File(['slides'], 'deck.pdf'))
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

  it('keeps Generate Note disabled until the model catalog is ready', async () => {
    catalogState.status = 'loading'
    catalogState.sources = []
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

    catalogState.status = 'ready'
    catalogState.sources = [makeSource('studio', 'Studio', 'endpoint', undefined, { is_default: true })]
    rerender(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    await waitFor(() => expect(generateButton).toBeEnabled())
  })

  it('blocks submission when the note model is blocked for the purpose', async () => {
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [{ id: 'gpt-4', label: 'GPT-4', blocked: { note_generation: { code: 'blocked', reason: 'Not available' } } }],
        { is_default: true },
      ),
    ]
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slides = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
    if (!slides) throw new Error('Missing slide picker')
    await user.upload(slides, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    expect(screen.getByRole('button', { name: 'Generate Note' })).toBeDisabled()
  })

  it('uses the automatic parsing choice from another endpoint and submits its source', async () => {
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [
          {
            id: 'note-model',
            label: 'Note Model',
            blocked: {
              parsing: { code: 'blocked', reason: 'Not for parsing' },
              slide_parsing: { code: 'blocked', reason: 'Not for parsing' },
              lecture_parsing: { code: 'blocked', reason: 'Not for parsing' },
            },
          },
        ],
        { is_default: true },
      ),
      makeSource('lab', 'Lab', 'endpoint', [
        {
          id: 'qwen3.8:27b',
          label: 'qwen3.8:27b',
          blocked: { note_generation: { code: 'blocked', reason: 'Not for notes' } },
        },
      ]),
    ]
    setDefaults('note-model', 'studio')
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector(
      'input[type="file"][accept=".pdf,.ppt,.pptx,.key"]',
    ) as HTMLInputElement
    await user.upload(slideInput, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    expect(screen.getByRole('button', { name: 'qwen3.8:27b · Lab' })).toHaveTextContent('qwen3.8:27b')
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    const generateButton = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(generateButton).toBeEnabled())
    await user.click(generateButton)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        slidesModel: 'qwen3.8:27b',
        slidesProvider: 'lab',
        noteModel: 'note-model',
        noteProvider: 'studio',
      }),
    )
  })

  it('submits the chosen endpoint source when two endpoints offer the same model name', async () => {
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [
          {
            id: 'gpt-4',
            label: 'GPT-4',
            blocked: {
              parsing: { code: 'blocked', reason: 'Not for parsing' },
              slide_parsing: { code: 'blocked', reason: 'Not for parsing' },
              lecture_parsing: { code: 'blocked', reason: 'Not for parsing' },
            },
          },
        ],
        { is_default: true },
      ),
      makeSource('scanner', 'Scanner', 'endpoint', [{ id: 'lens', label: 'Lens' }]),
      makeSource('other', 'Other', 'endpoint', [{ id: 'lens', label: 'Lens' }]),
    ]
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slides = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
    if (!slides) throw new Error('Missing slide picker')
    await user.upload(slides, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Lens · Scanner' })).toHaveTextContent('Scanner')

    await user.click(screen.getByRole('button', { name: 'Lens · Scanner' }))
    await user.click(within(screen.getByRole('group', { name: 'Other' })).getByRole('option', { name: 'Lens' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ slidesModel: 'lens', slidesProvider: 'other', noteProvider: 'studio' }),
    )
  })

  it('submits only purpose-approved parsing and note models', async () => {
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [
          {
            id: 'parse-model',
            label: 'Parse Model',
            blocked: { note_generation: { code: 'blocked', reason: 'Not for notes' } },
          },
          {
            id: 'note-model',
            label: 'Note Model',
            blocked: {
              parsing: { code: 'blocked', reason: 'Not for parsing' },
              slide_parsing: { code: 'blocked', reason: 'Not for parsing' },
              lecture_parsing: { code: 'blocked', reason: 'Not for parsing' },
            },
          },
        ],
        { is_default: true },
      ),
    ]
    setDefaults('note-model', 'studio')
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
        slidesProvider: 'studio',
        noteModel: 'note-model',
        noteProvider: 'studio',
      }),
    )
  })

  it('lets a manual parsing choice override the automatic choice and keeps its source', async () => {
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [
          {
            id: 'gpt-4',
            label: 'GPT-4',
            blocked: {
              parsing: { code: 'blocked', reason: 'Not for parsing' },
              slide_parsing: { code: 'blocked', reason: 'Not for parsing' },
              lecture_parsing: { code: 'blocked', reason: 'Not for parsing' },
            },
          },
        ],
        { is_default: true },
      ),
      makeSource('lab', 'Lab', 'endpoint', [{ id: 'lens', label: 'Lens' }]),
      makeSource('backup', 'Backup', 'endpoint', [{ id: 'scanner', label: 'Scanner' }]),
    ]
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slides = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
    if (!slides) throw new Error('Missing slide picker')
    await user.upload(slides, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('button', { name: 'Lens · Lab' }))
    await user.click(
      within(screen.getByRole('group', { name: 'Backup' })).getByRole('option', { name: 'Scanner' }),
    )
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ slidesModel: 'scanner', slidesProvider: 'backup' }),
    )
  })

  it('selects a language directly and submits its value with the selected materials and models', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slides = new File(['slides'], 'slides.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), slides)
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

    expect(screen.getByRole('button', { name: 'GPT-4 · Studio' })).toBeInTheDocument()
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
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), secondSlide)

    expect(screen.getByText('deck-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('deck-2.pdf')).toBeInTheDocument()
  })

  it('keeps the first slide when a second slide has the same name and explains the duplicate', async () => {
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const slideInput = document.querySelector('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]') as HTMLInputElement
    const firstSlide = new File(['first'], 'slides.pdf', { type: 'application/pdf' })
    const secondSlide = new File(['second'], 'slides.pdf', { type: 'application/pdf' })
    await user.upload(slideInput, firstSlide)
    await user.upload(screen.getByLabelText('Upload slides (PDF)'), secondSlide)

    expect(screen.getAllByText('slides.pdf')).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Two slide files are both named “slides.pdf”. The first one is kept. Rename the other file, then add it again.',
    )

    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    await user.click(screen.getByRole('button', { name: 'Generate Note' }))
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        files: [expect.objectContaining({ name: 'slides.pdf', type: 'slides', file: firstSlide })],
      }),
    )
  })

  it('asks for a PDF when the initial slide is a PowerPoint file', () => {
    const pptx = createNoteFile('slides', new File(['ppt'], 'deck.pptx'))
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} initialFiles={[pptx]} />)

    expect(screen.getByRole('alert')).toHaveTextContent(
      'PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF.',
    )
    expect(screen.queryByText('deck.pptx')).not.toBeInTheDocument()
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
    updated_at: '2026-12-30T10:00:00Z',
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

  it('shows and requires the recording parsing model only while the recording uses screenshots', async () => {
    mockTranscriptionResponse = { settings: null, issue: unconfiguredIssue }
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [{
          id: 'text-only',
          label: 'Text Only',
          blocked: { lecture_parsing: { code: 'vision_unsupported', reason: 'This model cannot read images.' } },
        }],
        { is_default: true },
      ),
    ]
    setDefaults('text-only', 'studio')
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    await screen.findByRole('link', { name: 'Set up transcription' })

    const recordingInput = document.querySelector(
      'input[type="file"][accept="audio/*,video/*,.ts"]',
    ) as HTMLInputElement
    await user.upload(recordingInput, new File(['recording'], 'lecture.mp4', { type: 'video/mp4' }))
    await user.click(screen.getByRole('checkbox', { name: /I have subtitle file/ }))
    await user.upload(screen.getByLabelText('Upload subtitle file'), new File(['text'], 'captions.srt'))
    await user.click(screen.getByLabelText('Use screenshots'))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))

    expect(screen.queryByText('Parsing Model for Recording')).not.toBeInTheDocument()
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())

    await user.click(screen.getByLabelText('Use screenshots'))
    expect(screen.getByText('Parsing Model for Recording')).toBeInTheDocument()
    await waitFor(() => expect(submit).toBeDisabled())

    await user.click(screen.getByLabelText('Use screenshots'))
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      recordingModel: undefined,
      recordingProvider: undefined,
    }))
    const [options] = mockOnSubmit.mock.calls[0]
    expect(options.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'recording', selectedSources: ['transcript'] }),
    ]))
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
        mode: 'single',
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

  it('explains the external Agent chapter writer options and disabled outline review', () => {
    setExternalAgentDefault()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    const group = screen.getByRole('radiogroup', { name: 'Chapter writer' })
    const wholeNote = within(group).getByRole('radio', { name: /Let Codex write the whole note/ })
    const outline = within(group).getByRole('radio', {
      name: /Let Codex write the outline; an API model writes the chapters/,
    })
    expect(wholeNote).toBeChecked()
    expect(outline).not.toBeChecked()
    expect(screen.getByText('Uses login quota, without outline review')).toBeInTheDocument()
    expect(screen.queryByText('Chapters are billed by API usage')).not.toBeInTheDocument()

    const review = screen.getByRole('checkbox', { name: /Review the outline before generating/ })
    expect(review).toBeDisabled()
    expect(review).not.toBeChecked()
    expect(
      screen.getByText('There is no separate outline step when writing the whole note at once'),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('knowledge-suggestion-note'),
    ).toHaveTextContent(
      'After generation, knowledge suggestions are organized automatically with gpt-5-codex (Codex, Uses login quota).',
    )
    const change = screen.getByRole('link', { name: 'Change' })
    expect(change).toHaveAttribute('href', '/setting?section=models#defaults')
    expect(change).toHaveAttribute('target', '_blank')
  })

  it('sends the API chapter writer model and source when an external Agent writes the outline', async () => {
    catalogState.sources = [
      makeSource(
        'studio',
        'Studio',
        'endpoint',
        [
          { id: 'gpt-4', label: 'GPT-4' },
          { id: 'gpt-3.5-turbo', label: 'GPT-3.5 Turbo' },
        ],
        { is_default: true },
      ),
      makeSource('agent:codex', 'Codex', 'agent', [{ id: 'gpt-5-codex' }]),
    ]
    setDefaults('gpt-5-codex', 'agent:codex')
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)

    await user.click(
      screen.getByRole('radio', { name: /Let Codex write the outline; an API model writes the chapters/ }),
    )
    const agentMode = screen.getByTestId('agent-note-mode')
    expect(within(agentMode).getByText('Chapters are billed by API usage')).toBeInTheDocument()
    const chapterTrigger = within(agentMode).getByRole('button', { name: 'GPT-4 · Studio' })
    expect(chapterTrigger).toHaveTextContent('GPT-4')
    await user.click(chapterTrigger)
    expect(screen.queryByRole('group', { name: 'Codex' })).not.toBeInTheDocument()
    await user.click(within(screen.getByRole('group', { name: 'Studio' })).getByRole('option', { name: 'GPT-3.5 Turbo' }))

    const review = screen.getByRole('checkbox', { name: /Review the outline before generating/ })
    expect(review).toBeEnabled()
    expect(
      screen.getByTestId('knowledge-suggestion-note'),
    ).toHaveTextContent(
      'After generation, knowledge suggestions are organized automatically with GPT-3.5 Turbo (Studio, Billed by API usage).',
    )

    const slides = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
    if (!slides) throw new Error('Missing slide picker')
    await user.upload(slides, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        noteModel: 'gpt-5-codex',
        noteProvider: 'agent:codex',
        mode: 'chaptered',
        chapterModel: 'gpt-3.5-turbo',
        chapterProvider: 'studio',
      }),
    )
  })

  it('uses the saved knowledge suggestion default when one exists', () => {
    setDefaults('gpt-4', 'studio', 'saved', {
      knowledge_suggestion: {
        endpoint_id: 'studio',
        model: 'gpt-3.5-turbo',
        source: 'saved',
        invalidated: null,
      },
    })
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    expect(screen.getByTestId('knowledge-suggestion-note')).toHaveTextContent(
      'After generation, knowledge suggestions are organized automatically with GPT-3.5 Turbo (Studio, Billed by API usage).',
    )
  })

  it('shows the retained knowledge suggestion default when it was invalidated', () => {
    setDefaults('gpt-4', 'studio', 'saved', {
      knowledge_suggestion: {
        endpoint_id: 'studio',
        model: 'gpt-4',
        source: 'fallback',
        invalidated: {
          profile_id: 'p-old',
          profile_name: 'Old Profile',
          endpoint_id: 'studio',
          model: 'gpt-removed',
          reason: 'model_unavailable',
        },
      },
    })
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    expect(screen.getByTestId('knowledge-suggestion-note')).toHaveTextContent(
      'After generation, knowledge suggestions are organized automatically with gpt-removed (Studio, Billed by API usage).',
    )
  })

  it('omits billing wording from the knowledge suggestion line on the hosted edition', () => {
    mockLocalAuthMode = false
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const line = screen.getByTestId('knowledge-suggestion-note')
    expect(line).toHaveTextContent(
      'After generation, knowledge suggestions are organized automatically with GPT-4 (Studio).',
    )
    expect(line).not.toHaveTextContent('Billed by API usage')
    expect(line).not.toHaveTextContent('Uses login quota')
  })

  it('explains the chapter-only mind map when automatic knowledge points are unchecked and restores the choice on reopen', async () => {
    const user = userEvent.setup()
    render(<ReopenableDialog />)
    await user.click(screen.getByRole('button', { name: 'New note' }))
    const explain = () => screen.getByRole('checkbox', { name: 'Explain knowledge points automatically' })
    const hint = 'The mind map then shows only chapters and the points you add. You can generate knowledge points there later.'
    expect(explain()).toBeChecked()
    expect(screen.queryByText(hint)).not.toBeInTheDocument()
    expect(screen.getByTestId('knowledge-suggestion-note')).toBeInTheDocument()

    await user.click(explain())
    expect(explain()).not.toBeChecked()
    expect(screen.getByText(hint)).toBeInTheDocument()
    expect(screen.queryByTestId('knowledge-suggestion-note')).not.toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New note' }))
    expect(explain()).toBeChecked()
    expect(screen.queryByText(hint)).not.toBeInTheDocument()
    expect(screen.getByTestId('knowledge-suggestion-note')).toBeInTheDocument()
  })

  it('submits no explainPoints while checked and keeps false on a retry after unchecking', async () => {
    const onSubmit = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Storage full'))
      .mockResolvedValueOnce(undefined)
    const user = userEvent.setup()
    render(<ReopenableDialog onSubmit={onSubmit} />)
    async function openAndPrepare(): Promise<HTMLElement> {
      await user.click(screen.getByRole('button', { name: 'New note' }))
      await user.upload(
        screen.getByLabelText('Upload slides (PDF)'),
        new File(['slides'], 'deck.pdf', { type: 'application/pdf' }),
      )
      const terms = screen.queryByRole('checkbox', { name: 'terms_agree_local' })
      if (terms) await user.click(terms)
      const generate = screen.getByRole('button', { name: 'Generate Note' })
      await waitFor(() => expect(generate).toBeEnabled())
      return generate
    }

    await user.click(await openAndPrepare())
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('explainPoints')

    const generate = await openAndPrepare()
    await user.click(screen.getByRole('checkbox', { name: 'Explain knowledge points automatically' }))
    await user.click(generate)
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage full')
    expect(onSubmit.mock.calls[1][0]).toMatchObject({ explainPoints: false })
    await user.click(generate)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3))
    expect(onSubmit.mock.calls[2][0]).toMatchObject({ explainPoints: false })
  })

  it('submits the selected source when two endpoints offer the same note model name', async () => {
    catalogState.sources = [
      makeSource('studio', 'Studio', 'endpoint', [{ id: 'gpt-4', label: 'GPT-4' }], { is_default: true }),
      makeSource('other', 'Other', 'endpoint', [{ id: 'gpt-4', label: 'GPT-4' }]),
    ]
    const user = userEvent.setup()
    render(<NewNoteDialog isOpen={true} onClose={mockOnClose} onSubmit={mockOnSubmit} />)
    const slides = document.querySelector<HTMLInputElement>('input[type="file"][accept=".pdf,.ppt,.pptx,.key"]')
    if (!slides) throw new Error('Missing slide picker')
    await user.upload(slides, new File(['slides'], 'deck.pdf', { type: 'application/pdf' }))
    await user.click(screen.getAllByRole('button', { name: 'GPT-4 · Studio' }).at(-1)!)
    await user.click(within(screen.getByRole('group', { name: 'Other' })).getByRole('option', { name: 'GPT-4' }))
    await user.click(screen.getByRole('checkbox', { name: 'terms_agree_local' }))
    const submit = screen.getByRole('button', { name: 'Generate Note' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    expect(mockOnSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ noteModel: 'gpt-4', noteProvider: 'other' }),
    )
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
    mockLocalAuthMode = true
    mockTranscriptionResponse = { settings: null, issue: null }
    catalogState.status = 'ready'
    catalogState.sources = [makeSource('studio', 'Studio', 'endpoint', undefined, { is_default: true })]
    setDefaults()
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
