import type { ReactNode } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderSlotTree, settleLazyContent, type SlotHarnessOptions, type SlotPropsBundle } from '../../test/slotHarness'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY } from '../../lib/paperReaderTranslationSettings'
import { CORE_SETTINGS_ITEMS, CORE_SETTINGS_SECTIONS, type SettingsCatalogSnapshot } from '../../platform/settingsCatalog'
import { SettingsCatalogProvider } from '../../platform/SettingsCatalogProvider'
import { registerSettingsItem } from '../../platform/settingsItems'
import { registerSettingsSection } from '../../platform/plugins/settingsSections'
import { SettingsPage } from './SettingsPage'

const mockSetEndpoint = vi.fn()
const mockSaveEndpoint = vi.fn()
const mockTestEndpoint = vi.fn()
const mockLoadEndpointModels = vi.fn()
const mockDeleteEndpoint = vi.fn()
const mockGetPaperReaderTranslationSettings = vi.fn()
const mockSavePaperReaderTranslationSettings = vi.fn()
const mockGetMinerUSettings = vi.fn()
const mockSaveMinerUSettings = vi.fn()
const mockGetTranscriptionSettings = vi.fn()
const mockGetAgentProviders = vi.fn()
const mockGetProfiles = vi.fn()
const mockSetEndpointEnabled = vi.fn()
const mockReorderEndpoints = vi.fn()
const mockGetChatInstruction = vi.fn()
const mockSaveChatInstruction = vi.fn()
const mockResetChatInstruction = vi.fn()
const mockListShares = vi.fn()
const mockListProposals = vi.fn()
const mockLogout = vi.fn()
const mockStartAccountExport = vi.fn()
const mockGetTaskStatus = vi.fn()
const mockCreateAccountExportDownloadLink = vi.fn()
const mockGetAccountDeletion = vi.fn()
const mockRequestAccountDeletion = vi.fn()
const mockCancelAccountDeletion = vi.fn()
const mockSetDeletionPurgeAfter = vi.fn()
let mockEndpointStatus: Record<string, { state: 'ok' | 'error'; latencyMs: number | null; message: string }> = {}
let dragEnd: ((event: { active: { id: string }; over: { id: string } | null }) => void) | undefined

const liveModels = [
  { id: 'gpt-5.5', name: 'GPT 5.5' },
  { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
]

let endpointConfig: Record<string, unknown>
let extraEndpointConfigs: Record<string, unknown>[]
const defaultPaperReaderTranslationOptions = {
  translate_tables: true,
  translate_mineru_non_translatable_text: true,
  table_skip_word_threshold: 3,
  force_translate_table_header_edges: true,
}
let storedPaperReaderTranslationOptions = { ...defaultPaperReaderTranslationOptions }
let mockLocalAuthMode = true
let mockIsAdmin = false
let locationState = { pathname: '/setting', search: '', hash: '' }

vi.mock('../../hooks/useTrashUndo', () => ({ useTrashUndo: () => vi.fn() }))

vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockLocalAuthMode
  },
  useAuth: () => ({
    user: {
      username: 'alice',
      role: mockIsAdmin ? 'admin' : 'user',
      email: 'alice@example.com',
      displayName: 'Alice',
    },
    isAdmin: mockIsAdmin,
    updateDisplayName: vi.fn(),
    logout: mockLogout,
    setDeletionPurgeAfter: mockSetDeletionPurgeAfter,
  }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}))

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>()
  return {
    ...actual,
    DndContext: (props: { children: ReactNode; onDragEnd?: typeof dragEnd }) => {
      dragEnd = props.onDragEnd
      return <>{props.children}</>
    },
  }
})

vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

vi.mock('../../services/api', () => ({
  apiService: {
    getPaperReaderTranslationOptions: (...args: unknown[]) => mockGetPaperReaderTranslationSettings(...args),
    savePaperReaderTranslationOptions: (...args: unknown[]) => mockSavePaperReaderTranslationSettings(...args),
    getMinerUSettings: (...args: unknown[]) => mockGetMinerUSettings(...args),
    saveMinerUSettings: (...args: unknown[]) => mockSaveMinerUSettings(...args),
    getTranscriptionSettings: (...args: unknown[]) => mockGetTranscriptionSettings(...args),
    getChatInstruction: (...args: unknown[]) => mockGetChatInstruction(...args),
    saveChatInstruction: (...args: unknown[]) => mockSaveChatInstruction(...args),
    resetChatInstruction: (...args: unknown[]) => mockResetChatInstruction(...args),
    listShares: (...args: unknown[]) => mockListShares(...args),
    listPlugins: async () => ({ plugins: [], uninstalled: [] }),
    listProposals: (...args: unknown[]) => mockListProposals(...args),
    listAccessTokens: async () => ({ creatable: true, tokens: [] }),
    startAccountExport: (...args: unknown[]) => mockStartAccountExport(...args),
    getTaskStatus: (...args: unknown[]) => mockGetTaskStatus(...args),
    createAccountExportDownloadLink: (...args: unknown[]) => mockCreateAccountExportDownloadLink(...args),
    getAccountDeletion: (...args: unknown[]) => mockGetAccountDeletion(...args),
    requestAccountDeletion: (...args: unknown[]) => mockRequestAccountDeletion(...args),
    cancelAccountDeletion: (...args: unknown[]) => mockCancelAccountDeletion(...args),
    getAgentProviders: (...args: unknown[]) => mockGetAgentProviders(...args),
    getProfiles: (...args: unknown[]) => mockGetProfiles(...args),
  },
}))

vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => ({ sources: [], status: 'ready', error: null, refresh: vi.fn() }),
  useOptionalModelCatalog: () => ({ sources: [], status: 'ready', error: null, refresh: vi.fn() }),
}))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    endpointId: endpointConfig.endpoint_id,
    endpoints: [endpointConfig, ...extraEndpointConfigs],
    activeEndpoint: endpointConfig,
    modelsError: null,
    setEndpoint: mockSetEndpoint,
    saveEndpoint: mockSaveEndpoint,
    testEndpoint: mockTestEndpoint,
    loadEndpointModels: mockLoadEndpointModels,
    deleteEndpoint: mockDeleteEndpoint,
    setEndpointEnabled: mockSetEndpointEnabled,
    reorderEndpoints: mockReorderEndpoints,
    endpointStatus: mockEndpointStatus,
    isLoading: false,
    configStatus: 'ready',
  }),
}))

function LocationProbe() {
  const { pathname, search, hash } = useLocation()
  locationState = { pathname, search, hash }
  return null
}

function HistoryControls() {
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>
        History back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        History forward
      </button>
    </>
  )
}

function SlotSettingsTree({
  slotProps,
  initialEntry,
  withHistory,
}: {
  slotProps: SlotPropsBundle
  initialEntry: string
  withHistory: boolean
}) {
  const readCatalog = slotProps.useSettingsSections as (
    selector: (snapshot: SettingsCatalogSnapshot) => SettingsCatalogSnapshot,
  ) => SettingsCatalogSnapshot
  const snapshot = readCatalog((value) => value)
  return (
    <SettingsCatalogProvider snapshot={snapshot}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <SettingsPage renderSlot={slotProps.renderSlot} />
        <LocationProbe />
        {withHistory && <HistoryControls />}
      </MemoryRouter>
    </SettingsCatalogProvider>
  )
}

async function renderSettings(
  initialEntry = '/setting?section=models',
  withHistory = false,
  options: Pick<SlotHarnessOptions, 'setup'> = {},
) {
  renderSlotTree(
    (slotProps) => (
      <SlotSettingsTree slotProps={slotProps} initialEntry={initialEntry} withHistory={withHistory} />
    ),
    { optional: false, ...options },
  )
  await settleLazyContent()
}

/** A tab link; section notes may link to the same section under the same name. */
function tab(name: string) {
  return within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name })
}

describe('SettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mockLocalAuthMode = true
    mockIsAdmin = false
    mockEndpointStatus = {}
    endpointConfig = {
      endpoint_id: 'codexProxy',
      display_name: 'Local codexProxy',
      driver: 'openai_responses',
      base_url: 'http://127.0.0.1:8080/v1',
      models_url: '',
      default_model: 'gpt-5.5',
      model_ids: ['gpt-5.5'],
      is_active: true,
      is_system: true,
      api_key_configured: true,
    }
    extraEndpointConfigs = []
    mockTestEndpoint.mockResolvedValue({ success: true, message: 'ok' })
    mockLoadEndpointModels.mockResolvedValue(liveModels)
    mockSaveEndpoint.mockImplementation(async (request) => ({
      ...endpointConfig,
      ...request,
      api_key_configured: true,
    }))
    storedPaperReaderTranslationOptions = { ...defaultPaperReaderTranslationOptions }
    mockGetPaperReaderTranslationSettings.mockResolvedValue({ ...storedPaperReaderTranslationOptions })
    mockSavePaperReaderTranslationSettings.mockImplementation(async (changes) => {
      storedPaperReaderTranslationOptions = { ...storedPaperReaderTranslationOptions, ...changes }
      return storedPaperReaderTranslationOptions
    })
    mockGetMinerUSettings.mockResolvedValue({ api_token_configured: false, editable: true })
    mockSaveMinerUSettings.mockResolvedValue({ api_token_configured: true, editable: true })
    mockGetTranscriptionSettings.mockResolvedValue({ settings: null, issue: null })
    mockListShares.mockResolvedValue([])
    mockListProposals.mockResolvedValue([])
    mockGetChatInstruction.mockResolvedValue({
      instruction: 'Be concise.',
      default_instruction: 'Default instruction.',
      is_custom: false,
      max_length: 200,
    })
    mockGetAccountDeletion.mockResolvedValue({
      scheduled: false,
      requested_at: null,
      purge_after: null,
      days_left: null,
    })
    mockGetAgentProviders.mockResolvedValue({
      providers: [
        {
          provider_id: 'pi',
          label: 'pi',
          description: 'Built-in pi agent',
          extends: 'pi',
          enabled: true,
          available: true,
          unavailable_code: '',
          unavailable_reason: '',
          models: [],
          modes: [],
          thinking_options: [],
        },
      ],
    })
    mockGetProfiles.mockResolvedValue({ profiles: [] })
  })

  it('shows the profile card in the account section', async () => {
    await renderSettings('/setting?section=account')

    expect(await screen.findByRole('region', { name: 'Profile' })).toBeInTheDocument()
    expect(screen.getByLabelText('Display name', { selector: 'input[value="Alice"]' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('aria-current', 'page')
  })

  it('shows model configuration to every user', async () => {
    await renderSettings()

    expect(tab('Models')).toHaveAttribute('aria-current', 'page')
    const list = await screen.findByRole('list', { name: 'Endpoints' })
    expect(within(list).getByRole('button', { name: /^Local codexProxy/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'New endpoint' })).toBeInTheDocument()
  })

  it('shows account and data settings to every user', async () => {
    const user = userEvent.setup()
    await renderSettings()

    await user.click(screen.getByRole('link', { name: 'Account' }))

    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=account')
    expect(await screen.findByRole('heading', { name: 'Export data' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Delete account' })).toBeInTheDocument()
    await waitFor(() => expect(mockGetAccountDeletion).toHaveBeenCalled())
  })

  it('searches all live endpoint models and saves multiple globally available models', async () => {
    mockLoadEndpointModels.mockResolvedValue([
      ...liveModels,
      ...Array.from({ length: 6 }, (_, index) => ({ id: `extra-${index}`, name: `Extra ${index}` })),
    ])
    const user = userEvent.setup()
    await renderSettings()

    expect(tab('Models')).toHaveAttribute('aria-current', 'page')
    await waitFor(() => expect(mockLoadEndpointModels).toHaveBeenCalledWith('codexProxy'))
    expect(mockLoadEndpointModels).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('checkbox', { name: 'GPT 5.5' })).toBeChecked()

    await user.type(screen.getByLabelText('Search models'), 'sonnet')
    expect(screen.queryByRole('checkbox', { name: 'GPT 5.5' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Claude Sonnet 4' }))
    await user.click(screen.getByRole('button', { name: 'Save and set as default' }))

    await waitFor(() =>
      expect(mockSaveEndpoint).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint_id: 'codexProxy',
          default_model: 'gpt-5.5',
          model_ids: ['gpt-5.5', 'claude-sonnet-4'],
          is_active: true,
        }),
      ),
    )
  })

  it('shows and validates a custom models endpoint when live discovery fails', async () => {
    mockLoadEndpointModels
      .mockRejectedValueOnce(new Error('No models returned by the endpoint.'))
      .mockResolvedValueOnce(liveModels)
    const user = userEvent.setup()
    await renderSettings()

    expect(await screen.findByText('No models returned by the endpoint.')).toBeInTheDocument()
    const endpoint = screen.getByLabelText('Custom models endpoint')
    await user.type(endpoint, 'ftp://unsafe.test/models')
    await user.click(screen.getByRole('button', { name: 'Save endpoint and retry' }))
    expect(await screen.findByText('Models endpoint must use http:// or https://.')).toBeInTheDocument()
    expect(mockSaveEndpoint).not.toHaveBeenCalled()

    await user.clear(endpoint)
    await user.type(endpoint, 'https://endpoint.test/custom/models')
    await user.click(screen.getByRole('button', { name: 'Save endpoint and retry' }))

    await waitFor(() =>
      expect(mockSaveEndpoint).toHaveBeenCalledWith(
        expect.objectContaining({ models_url: 'https://endpoint.test/custom/models' }),
      ),
    )
    await waitFor(() => expect(mockLoadEndpointModels).toHaveBeenCalledTimes(2))
  })

  it('keeps translation options available while a global model list is empty', async () => {
    endpointConfig = { ...endpointConfig, model_ids: [] }
    const user = userEvent.setup()
    await renderSettings()

    const readingLink = screen.getByRole('link', { name: 'Reading & toolbars' })
    await user.click(readingLink)
    expect(await screen.findByLabelText('Translate tables')).toBeChecked()
    expect(screen.getByLabelText('Also translate formulas, links and other skipped text')).toBeInTheDocument()
    expect(screen.queryByLabelText('Translation model')).not.toBeInTheDocument()
  })

  it('persists translation options without a model', async () => {
    const user = userEvent.setup()
    await renderSettings()

    await user.click(screen.getByRole('link', { name: 'Reading & toolbars' }))
    expect(await screen.findByLabelText('Translate tables')).toBeChecked()
    await user.click(screen.getByLabelText('Translate tables'))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mockSavePaperReaderTranslationSettings).toHaveBeenCalledWith({
        translate_tables: false,
      }),
    )
    expect(JSON.parse(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY) ?? '{}')).toEqual({
      translateTables: false,
      translateMineruNonTranslatableText: true,
      tableSkipWordThreshold: 3,
      forceTranslateTableHeaderEdges: true,
    })
  })

  describe('MinerU settings section', () => {
    it('saves a self-hosted MinerU token without showing it again', async () => {
      const user = userEvent.setup()
      await renderSettings()

      const tokenInput = await screen.findByLabelText('MinerU API token')
      expect(tokenInput).toHaveAttribute('type', 'password')
      await user.type(tokenInput, 'secret-token')
      await user.click(screen.getByRole('button', { name: 'Save MinerU token' }))

      await waitFor(() => expect(mockSaveMinerUSettings).toHaveBeenCalledWith('secret-token'))
      expect(await screen.findByText('MinerU token saved.')).toBeInTheDocument()
      expect(tokenInput).toHaveValue('')
      expect(tokenInput).toHaveAttribute('placeholder', 'Token configured. Enter a new token to replace it.')
    })

    it('clears a saved self-hosted MinerU token', async () => {
      mockGetMinerUSettings.mockResolvedValue({ api_token_configured: true, editable: true })
      mockSaveMinerUSettings.mockResolvedValue({ api_token_configured: false, editable: true })
      const user = userEvent.setup()
      await renderSettings()

      const clearButton = await screen.findByRole('button', { name: 'Clear saved token' })
      await user.click(clearButton)

      await waitFor(() => expect(mockSaveMinerUSettings).toHaveBeenCalledWith(''))
      expect(await screen.findByText('MinerU token cleared.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Clear saved token' })).not.toBeInTheDocument()
    })

    it('shows an error when MinerU settings fail to load', async () => {
      mockGetMinerUSettings.mockRejectedValueOnce(new Error('network down'))
      await renderSettings()

      expect(await screen.findByText('Failed to load MinerU settings.')).toBeInTheDocument()

      await userEvent.click(
        within(screen.getByRole('region', { name: 'PDF parsing (MinerU)' })).getByRole('button', { name: 'Retry' }),
      )

      expect(await screen.findByLabelText('MinerU API token')).toBeInTheDocument()
      expect(screen.queryByText('Failed to load MinerU settings.')).not.toBeInTheDocument()
    })

    it('hides a stale configured state when MinerU settings fail to reload', async () => {
      mockGetMinerUSettings
        .mockResolvedValueOnce({ api_token_configured: true, editable: true })
        .mockRejectedValueOnce(new Error('network down'))
      const user = userEvent.setup()
      await renderSettings()

      expect(await screen.findByPlaceholderText('Token configured. Enter a new token to replace it.')).toBeInTheDocument()
      await user.click(screen.getByRole('link', { name: 'Reading & toolbars' }))
      await user.click(tab('Models'))
      expect(await screen.findByText('Failed to load MinerU settings.')).toBeInTheDocument()
      expect(screen.queryByLabelText('MinerU API token')).not.toBeInTheDocument()
    })

    it('links the MinerU note to the token page in a new tab', async () => {
      await renderSettings()

      const link = await screen.findByRole('link', { name: 'Get a token' })
      expect(link).toHaveAttribute('href', 'https://mineru.net/apiManage/token')
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('hides the MinerU token section in the hosted edition', async () => {
      mockLocalAuthMode = false
      await renderSettings()

      expect(await screen.findByRole('heading', { name: 'Available models' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'PDF parsing (MinerU)' })).not.toBeInTheDocument()
      expect(mockGetMinerUSettings).not.toHaveBeenCalled()
    })
  })

  it('ignores a late translation options response after the user edits a draft', async () => {
    let resolveSettings!: (settings: {
      translate_tables: boolean
      translate_mineru_non_translatable_text: boolean
      table_skip_word_threshold: number
      force_translate_table_header_edges: boolean
    }) => void
    mockGetPaperReaderTranslationSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSettings = resolve
      }),
    )
    const user = userEvent.setup()
    await renderSettings('/setting?section=reading')

    const translateTables = await screen.findByLabelText('Translate tables')
    expect(translateTables).toBeChecked()
    await user.click(translateTables)
    expect(translateTables).not.toBeChecked()

    await act(async () => {
      resolveSettings({
        translate_tables: true,
        translate_mineru_non_translatable_text: true,
        table_skip_word_threshold: 3,
        force_translate_table_header_edges: true,
      })
    })

    expect(translateTables).not.toBeChecked()
  })

  it('keeps an unsaved translation draft when switching groups', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=reading')

    const translateTables = await screen.findByLabelText('Translate tables')
    expect(translateTables).toBeChecked()
    await user.click(translateTables)
    await user.click(tab('Models'))
    await user.click(screen.getByRole('link', { name: 'Reading & toolbars' }))

    expect(await screen.findByLabelText('Translate tables')).not.toBeChecked()
    expect(mockSavePaperReaderTranslationSettings).not.toHaveBeenCalled()
  })

  it('enables Save only for a change and keeps the change when saving fails', async () => {
    mockSavePaperReaderTranslationSettings.mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    await renderSettings('/setting?section=reading')

    const translateTables = await screen.findByLabelText('Translate tables')
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    await user.click(translateTables)
    expect(save).toBeEnabled()
    await user.click(translateTables)
    expect(save).toBeDisabled()

    await user.click(translateTables)
    await user.click(save)
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save translation settings.')
    expect(translateTables).not.toBeChecked()
    expect(save).toBeEnabled()
    expect(JSON.parse(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY) ?? '{}')).toEqual({
      translateTables: true,
      translateMineruNonTranslatableText: true,
      tableSkipWordThreshold: 3,
      forceTranslateTableHeaderEdges: true,
    })

    await user.click(save)
    expect(await screen.findByText('Saved')).toHaveAttribute('role', 'status')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save).toBeDisabled()
    expect(mockSavePaperReaderTranslationSettings).toHaveBeenLastCalledWith({ translate_tables: false })
    expect(JSON.parse(window.localStorage.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY) ?? '{}')).toEqual({
      translateTables: false,
      translateMineruNonTranslatableText: true,
      tableSkipWordThreshold: 3,
      forceTranslateTableHeaderEdges: true,
    })
  })

  it('links the translation note to the Models tab', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=reading')

    const translation = await screen.findByRole('region', { name: 'Paper translation' })
    await user.click(within(translation).getByRole('link', { name: 'Models' }))
    expect(locationState.search).toBe('?section=models')
  })

  it('shows the sample paper text at the chosen size', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=reading')

    const sample = screen.getByText('Paper text appears at this size.')
    expect(sample).toHaveStyle({ fontSize: '15px' })
    await user.click(screen.getByRole('button', { name: 'Increase font size' }))
    expect(sample).toHaveStyle({ fontSize: '16px' })
  })

  it('scrolls the tab strip to the current tab', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'NAV') return new DOMRect(0, 0, 200, 40)
      return new DOMRect(this.textContent === 'Shares' ? 260 : 0, 0, 80, 40)
    })
    try {
      await renderSettings('/setting?section=shares')
      expect(screen.getByRole('navigation', { name: 'Settings sections' }).scrollLeft).toBe(140)
    } finally {
      rect.mockRestore()
    }
  })

  it('shows a visible waiting state while testing an endpoint connection', async () => {
    let resolveTest!: (result: { success: boolean; message: string }) => void
    mockTestEndpoint.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTest = resolve
      }),
    )
    const user = userEvent.setup()
    await renderSettings()

    await user.click(screen.getByRole('button', { name: 'Test connection' }))

    expect(screen.getByRole('button', { name: 'Testing connection' })).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolveTest({ success: true, message: 'Connection successful' })
    })
    expect(await screen.findByText('Connection successful')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Test connection' })).not.toHaveAttribute('aria-busy', 'true')
  })

  it('ignores a stale model discovery response after switching endpoints', async () => {
    let resolveFirstEndpoint!: (models: typeof liveModels) => void
    extraEndpointConfigs = [
      {
        ...endpointConfig,
        endpoint_id: 'endpoint-b',
        display_name: 'Endpoint B',
        default_model: 'endpoint-b-model',
        model_ids: ['endpoint-b-model'],
        is_active: false,
      },
    ]
    mockLoadEndpointModels.mockImplementation((endpointId: string) => {
      if (endpointId === 'codexProxy') {
        return new Promise((resolve) => {
          resolveFirstEndpoint = resolve
        })
      }
      return Promise.resolve([{ id: 'endpoint-b-model', name: 'Endpoint B model' }])
    })
    const user = userEvent.setup()
    await renderSettings()

    await waitFor(() => expect(mockLoadEndpointModels).toHaveBeenCalledWith('codexProxy'))
    await user.click(screen.getByRole('button', { name: 'Endpoint B' }))
    expect(await screen.findByRole('checkbox', { name: 'Endpoint B model' })).toBeChecked()

    await act(async () => {
      resolveFirstEndpoint([{ id: 'stale-model', name: 'Stale model' }])
    })

    expect(screen.getByRole('checkbox', { name: 'Endpoint B model' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Stale model' })).not.toBeInTheDocument()
  })

  it('clears the previous endpoint models while the next endpoint loads', async () => {
    extraEndpointConfigs = [
      {
        ...endpointConfig,
        endpoint_id: 'endpoint-b',
        display_name: 'Endpoint B',
        default_model: 'endpoint-b-model',
        model_ids: ['endpoint-b-model'],
        is_active: false,
      },
    ]
    mockLoadEndpointModels.mockImplementation((endpointId: string) =>
      endpointId === 'codexProxy'
        ? Promise.resolve([{ id: 'codex-model', name: 'Codex model' }])
        : new Promise(() => undefined),
    )
    const user = userEvent.setup()
    await renderSettings()

    expect(await screen.findByRole('checkbox', { name: 'Codex model' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Endpoint B' }))

    expect(screen.queryByRole('checkbox', { name: 'Codex model' })).not.toBeInTheDocument()
    expect(screen.getByText('Loading models…')).toBeInTheDocument()
  })

  it('deletes a user-created endpoint after confirmation and keeps built-in endpoints undeletable', async () => {
    extraEndpointConfigs = [
      {
        ...endpointConfig,
        endpoint_id: 'apiproxy',
        display_name: 'apiproxy',
        is_active: false,
        is_system: false,
      },
    ]
    mockDeleteEndpoint.mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renderSettings()

    expect(screen.queryByRole('button', { name: 'Delete endpoint' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'apiproxy' }))
    await user.click(screen.getByRole('button', { name: 'Delete endpoint' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(mockDeleteEndpoint).toHaveBeenCalledWith('apiproxy', undefined))
    expect(await screen.findByText('Endpoint deleted.')).toBeInTheDocument()
  })

  it('does not allow an endpoint without saved models to become active', async () => {
    endpointConfig = { ...endpointConfig, model_ids: [], default_model: '', is_active: false }
    await renderSettings()

    expect(await screen.findByRole('button', { name: 'Set as default' })).toBeDisabled()
    expect(mockSetEndpoint).not.toHaveBeenCalled()
  })

  describe('endpoint management', () => {
    const secondEndpoint = (overrides: Record<string, unknown> = {}) => ({
      ...endpointConfig,
      endpoint_id: 'mine',
      display_name: 'Mine',
      driver: 'openai_chat',
      base_url: 'https://api.mine.test/v1',
      model_ids: ['mine-model'],
      default_model: 'mine-model',
      is_active: false,
      is_system: false,
      enabled: true,
      api_key_hint: '1234',
      ...overrides,
    })

    it('asks for the API key instead of an error when a keyless endpoint returns no models', async () => {
      endpointConfig = { ...endpointConfig, api_key_configured: false }
      mockLoadEndpointModels.mockResolvedValue([])
      await renderSettings()

      expect(
        await screen.findByText('Paste your API key above and save it. The model list then loads automatically.'),
      ).toBeInTheDocument()
      expect(screen.queryByText('No models returned by the endpoint.')).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Refresh list' })).toBeEnabled()
    })

    it('reports an empty model list from an endpoint that has a saved key', async () => {
      mockLoadEndpointModels.mockResolvedValue([])
      await renderSettings()

      expect(await screen.findByRole('alert')).toHaveTextContent('No models returned by the endpoint.')
      expect(
        screen.queryByText('Paste your API key above and save it. The model list then loads automatically.'),
      ).not.toBeInTheDocument()
    })

    it('reports a failed model request even when the endpoint has no key', async () => {
      endpointConfig = { ...endpointConfig, api_key_configured: false }
      mockLoadEndpointModels.mockRejectedValue(new Error('offline'))
      await renderSettings()

      expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    })

    it('adds a model id by hand, rejects duplicates, and lets custom ids be removed', async () => {
      const user = userEvent.setup()
      await renderSettings()
      await screen.findByLabelText('GPT 5.5')

      const input = screen.getByLabelText('Add model id')
      await user.type(input, 'llama3.2{Enter}')
      expect(screen.getByLabelText('Remove llama3.2')).toBeInTheDocument()

      await user.type(input, 'llama3.2')
      await user.click(screen.getByText('Add model'))
      expect(screen.getByRole('alert')).toHaveTextContent('That model is already in the list.')

      await user.clear(input)
      await user.click(screen.getByText('Add model'))
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a model id.')

      await user.click(screen.getByText('Save'))
      await waitFor(() =>
        expect(mockSaveEndpoint).toHaveBeenCalledWith(expect.objectContaining({ model_ids: ['gpt-5.5', 'llama3.2'] })),
      )

      await user.click(screen.getByLabelText('Remove llama3.2'))
      expect(screen.queryByLabelText('Remove llama3.2')).not.toBeInTheDocument()
    })

    it('stops adding model ids at the 200 model limit', async () => {
      endpointConfig = { ...endpointConfig, model_ids: Array.from({ length: 200 }, (_, index) => `m${index}`) }
      mockLoadEndpointModels.mockRejectedValue(new Error('offline'))
      const user = userEvent.setup()
      await renderSettings()

      // Typing key by key would re-render all 200 rows on every character.
      const input = await screen.findByLabelText('Add model id')
      fireEvent.change(input, { target: { value: 'one-too-many' } })
      input.focus()
      await user.keyboard('{Enter}')

      expect(within(screen.getByRole('group', { name: 'Custom models' })).getByRole('alert')).toHaveTextContent(
        'An endpoint keeps at most 200 models.',
      )
      expect(screen.queryByLabelText('Remove one-too-many')).not.toBeInTheDocument()
    })

    it('prefills a new endpoint from a template and saves it', async () => {
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'New endpoint' }))
      expect(screen.queryByLabelText('Endpoint ID')).not.toBeInTheDocument()
      const templates = screen.getByRole('combobox', { name: 'Endpoint templates' })
      expect(templates).toHaveFocus()
      expect(within(templates).queryByRole('option', { name: 'OpenRouter' })).not.toBeInTheDocument()
      await user.selectOptions(templates, 'ollama')

      expect(screen.getByDisplayValue('http://host.docker.internal:11434/v1')).toBeInTheDocument()
      expect(screen.getByPlaceholderText('Paste API key')).toHaveValue('ollama')
      expect(screen.getByPlaceholderText('Paste API key')).toHaveAttribute('type', 'password')
      await user.type(screen.getByLabelText('Add model id'), 'llama3.2{Enter}')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      await waitFor(() =>
        expect(mockSaveEndpoint).toHaveBeenCalledWith(
          expect.objectContaining({
            endpoint_id: expect.stringMatching(/^ollama-[a-f0-9]{8}$/),
            display_name: 'Ollama',
            driver: 'openai_chat',
            base_url: 'http://host.docker.internal:11434/v1',
            api_key: 'ollama',
            model_ids: ['llama3.2'],
          }),
        ),
      )
    })

    it('explains that an unsaved endpoint loads its models after saving, without an error', async () => {
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'New endpoint' }))

      expect(
        screen.getByText('Save the endpoint to load its model list, or add model ids by hand.'),
      ).toBeInTheDocument()
      expect(screen.queryByText('No models returned by the endpoint.')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Refresh list' })).toBeDisabled()
    })

    it('requires a distinct display name when reusing a template', async () => {
      extraEndpointConfigs = [secondEndpoint({ display_name: 'OpenAI' })]
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'New endpoint' }))
      await user.selectOptions(screen.getByLabelText('Endpoint templates'), 'openai')
      expect(screen.getByLabelText('Display name')).toHaveAccessibleDescription(/name is taken/)
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
      await user.type(screen.getByLabelText('Display name'), ' 2')
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    })

    it.each([
      ['', 'Base URL is required.'],
      ['ftp://files.test/v1', 'Base URL must use http:// or https://.'],
    ])('refuses to save a new endpoint with base URL %j', async (baseUrl, message) => {
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'New endpoint' }))
      const baseUrlField = screen.getByPlaceholderText('https://api.example.com/v1')
      if (baseUrl) await user.type(baseUrlField, baseUrl)
      await user.click(screen.getByRole('button', { name: 'Save' }))

      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(mockSaveEndpoint).not.toHaveBeenCalled()
    })

    it('shows the backend rejection of an unsafe base URL', async () => {
      mockSaveEndpoint.mockRejectedValueOnce(new Error('Endpoint base URL must resolve to a public HTTPS address'))
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'Save' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('must resolve to a public HTTPS address')
    })

    it('shows the stored key as masked suffix without revealing the key', async () => {
      endpointConfig = { ...endpointConfig, api_key_hint: '9f3c' }
      await renderSettings()

      expect(await screen.findByPlaceholderText('Saved ••••9f3c; leave blank to keep it')).toHaveValue('')
    })

    it('shows the id of a saved endpoint as text under its name', async () => {
      await renderSettings()

      expect(screen.getByRole('heading', { name: 'Local codexProxy' })).toBeInTheDocument()
      expect(screen.getByText('codexProxy', { selector: 'code' })).toBeInTheDocument()
      expect(screen.queryByLabelText('Endpoint ID')).not.toBeInTheDocument()
    })

    it('moves focus to the form title after choosing an endpoint', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'Mine' }))

      expect(screen.getByRole('heading', { name: 'Mine' })).toHaveFocus()
    })

    it('offers to set only a non-default endpoint as the default', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      mockSetEndpoint.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await renderSettings()

      expect(screen.queryByRole('button', { name: 'Set as default' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Mine' }))
      await user.click(screen.getByRole('button', { name: 'Set as default' }))

      await waitFor(() => expect(mockSetEndpoint).toHaveBeenCalledWith('mine'))
    })

    it('hides an endpoint from the model pickers and shows it again', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      mockSetEndpointEnabled.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: /^Mine/ }))
      const toggle = screen.getByRole('switch', { name: 'Show in model pickers' })
      expect(toggle).toBeChecked()
      await user.click(toggle)

      await waitFor(() => expect(mockSetEndpointEnabled).toHaveBeenCalledWith('mine', false))
      expect(await screen.findByText('Endpoint hidden from the model pickers.')).toBeInTheDocument()
    })

    it('marks a disabled endpoint in the list and enables it again', async () => {
      extraEndpointConfigs = [secondEndpoint({ enabled: false })]
      mockSetEndpointEnabled.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await renderSettings()

      const row = screen.getByRole('button', { name: /^Mine/ })
      expect(within(row).getByText('Disabled')).toBeInTheDocument()
      await user.click(row)
      await user.click(screen.getByRole('switch', { name: 'Show in model pickers' }))

      await waitFor(() => expect(mockSetEndpointEnabled).toHaveBeenCalledWith('mine', true))
    })

    it('can hide a system endpoint that is not the default', async () => {
      extraEndpointConfigs = [
        secondEndpoint({ endpoint_id: 'openrouter', display_name: 'OpenRouter', is_system: true }),
      ]
      mockSetEndpointEnabled.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'OpenRouter' }))
      await user.click(screen.getByRole('switch', { name: 'Show in model pickers' }))

      await waitFor(() => expect(mockSetEndpointEnabled).toHaveBeenCalledWith('openrouter', false))
      expect(screen.queryByRole('button', { name: 'Delete endpoint' })).not.toBeInTheDocument()
    })

    it('keeps the only endpoint enabled until a replacement exists', async () => {
      const user = userEvent.setup()
      await renderSettings()
      await user.click(screen.getByRole('switch', { name: 'Show in model pickers' }))
      const dialog = within(screen.getByRole('dialog', { name: 'Disable endpoint' }))
      expect(dialog.getByText(/Add another endpoint/)).toBeVisible()
      expect(dialog.getByRole('button', { name: 'Disable' })).toBeDisabled()
      await user.keyboard('{Escape}')
      expect(mockSetEndpointEnabled).not.toHaveBeenCalled()
    })

    it('shows the backend conflict when disabling is refused', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      mockSetEndpointEnabled.mockRejectedValue(new Error('Choose another default endpoint before disabling this one'))
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: /^Mine/ }))
      await user.click(screen.getByRole('switch', { name: 'Show in model pickers' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Choose another default endpoint before disabling')
    })

    it('shows the backend conflict when deleting is refused', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      mockDeleteEndpoint.mockRejectedValue(new Error('Choose another default endpoint before deleting this one'))
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: /^Mine/ }))
      await user.click(screen.getByRole('button', { name: 'Delete endpoint' }))
      await user.click(screen.getByRole('button', { name: 'Delete' }))

      const dialog = within(screen.getByRole('dialog', { name: 'Delete endpoint' }))
      expect(await dialog.findByText(/Choose another default endpoint before deleting/)).toHaveAttribute('role', 'alert')
      expect(dialog.getByRole('button', { name: 'Delete' })).toBeEnabled()
    })

    it('does not make a disabled endpoint the default', async () => {
      extraEndpointConfigs = [secondEndpoint({ enabled: false })]
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: /^Mine/ }))
      await user.click(screen.getByRole('button', { name: 'Set as default' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Enable this endpoint before making it the default.')
      expect(mockSetEndpoint).not.toHaveBeenCalled()
    })

    it('probes a chosen model and reports the latency', async () => {
      mockTestEndpoint.mockResolvedValue({
        success: true,
        message: 'Model gpt-5.5 responded',
        latency_ms: 321,
        model: 'gpt-5.5',
      })
      const user = userEvent.setup()
      await renderSettings()

      await user.selectOptions(screen.getByLabelText('Probe model'), 'gpt-5.5')
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => expect(mockTestEndpoint).toHaveBeenCalledWith('codexProxy', 'gpt-5.5'))
      expect(await screen.findByText('Model gpt-5.5 responded · 321 ms')).toBeInTheDocument()
    })

    it('tests the connection only when no probe model is chosen', async () => {
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => expect(mockTestEndpoint).toHaveBeenCalledWith('codexProxy', undefined))
    })

    it('shows a failed connection test as an error', async () => {
      mockTestEndpoint.mockRejectedValue(new Error('Network down'))
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Network down')
    })

    it('tags only the endpoints that need attention', async () => {
      extraEndpointConfigs = [
        secondEndpoint({ endpoint_id: 'good', display_name: 'Good' }),
        secondEndpoint({ endpoint_id: 'bad', display_name: 'Bad' }),
        secondEndpoint({ endpoint_id: 'keyless', display_name: 'Keyless', api_key_configured: false }),
      ]
      mockEndpointStatus = {
        good: { state: 'ok', latencyMs: 120, message: 'ok' },
        bad: { state: 'error', latencyMs: 40, message: 'down' },
      }
      await renderSettings()

      expect(screen.getByRole('button', { name: 'Local codexProxy Default' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Good' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Keyless Missing key' })).toBeInTheDocument()
      expect(screen.getByText('Missing key')).not.toHaveClass('text-destructive')
      expect(screen.getByRole('button', { name: 'Bad Connection failed' })).toHaveAttribute(
        'aria-description',
        'down · 40 ms',
      )
    })

    it('keeps the last test result of an endpoint beside its test button', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      mockEndpointStatus = { mine: { state: 'ok', latencyMs: 120, message: 'Connection successful' } }
      const user = userEvent.setup()
      await renderSettings()

      expect(screen.queryByText('Connection successful · 120 ms')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Mine' }))

      expect(screen.getByText('Connection successful · 120 ms')).toBeInTheDocument()
    })

    it('persists the new order after a drag', async () => {
      extraEndpointConfigs = [secondEndpoint(), secondEndpoint({ endpoint_id: 'third', display_name: 'Third' })]
      mockReorderEndpoints.mockResolvedValue(undefined)
      await renderSettings()

      act(() => dragEnd?.({ active: { id: 'third' }, over: { id: 'codexProxy' } }))

      await waitFor(() => expect(mockReorderEndpoints).toHaveBeenCalledWith(['third', 'codexProxy', 'mine']))
    })

    it('ignores a drop that leaves the order unchanged', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      await renderSettings()

      act(() => dragEnd?.({ active: { id: 'mine' }, over: { id: 'mine' } }))
      act(() => dragEnd?.({ active: { id: 'mine' }, over: null }))

      expect(mockReorderEndpoints).not.toHaveBeenCalled()
    })

    it('reports a failed reorder', async () => {
      extraEndpointConfigs = [secondEndpoint()]
      mockReorderEndpoints.mockRejectedValue(new Error('Server error'))
      await renderSettings()

      act(() => dragEnd?.({ active: { id: 'mine' }, over: { id: 'codexProxy' } }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Server error')
    })
  })

  it('registers the groups in order with extensible item slots', () => {
    expect(CORE_SETTINGS_SECTIONS.map((section) => section.id)).toEqual([
      'account',
      'models',
      'reading',
      'ai',
      'agents',
      'plugins',
      'shares',
    ])
    expect(CORE_SETTINGS_ITEMS.filter((item) => item.groupId === 'agents').map((item) => item.id)).toEqual([
      'access-tokens',
      'agent-proposals',
    ])
    expect(CORE_SETTINGS_ITEMS.filter((item) => item.groupId === 'models').map((item) => item.id)).toEqual([
      'endpoints',
      'defaults',
      'profiles',
      'providers',
      'transcription',
      'mineru',
    ])
    expect(CORE_SETTINGS_ITEMS.filter((item) => item.groupId === 'reading').map((item) => item.id)).toEqual([
      'toolbars',
      'font-size',
      'translation',
    ])
  })

  it('keeps a plugin-registered settings section addressable by URL and sorted by order', async () => {
    function ExtensionSection({ activeId }: { activeId: string }): JSX.Element | null {
      return activeId === 'extensions' ? <h2>Extension panel</h2> : null
    }
    await renderSettings('/setting?section=extensions', false, {
      setup(ctx) {
        registerSettingsSection(ctx, {
          id: 'extensions',
          labelKey: 'Extensions',
          order: 2.5,
          component: ExtensionSection,
        })
      },
    })

    expect(await screen.findByRole('link', { name: 'Extensions' })).toHaveAttribute('aria-current', 'page')
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Account',
      'Models',
      'Reading & toolbars',
      'Extensions',
      'AI behavior',
      'External agents',
      'Plugins',
      'Shares',
    ])
    expect(await screen.findByRole('heading', { name: 'Extension panel' })).toBeInTheDocument()
    await waitFor(() => expect(locationState.search).toBe('?section=extensions'))
  })

  it('rejects non-kebab settings section and item ids', async () => {
    function Noop(): JSX.Element {
      return <div />
    }
    await renderSettings('/setting?section=models', false, {
      setup(ctx) {
        expect(() =>
          registerSettingsSection(ctx, { id: 'Bad_Section', labelKey: 'Bad', order: 1, component: Noop }),
        ).toThrow(/lowercase kebab-case/)
        expect(() =>
          registerSettingsItem(ctx, { id: 'bad item', groupId: 'reading', order: 1, component: Noop, ownHeading: true }),
        ).toThrow(/lowercase kebab-case/)
        expect(() =>
          registerSettingsItem(ctx, { id: 'valid-item', groupId: 'Bad_Group', order: 1, component: Noop, ownHeading: true }),
        ).toThrow(/lowercase kebab-case/)
      },
    })
  })

  it('lets a plugin append an ordered item to an existing group', async () => {
    function ToolbarCustom(): JSX.Element {
      return <h2>Toolbar customization</h2>
    }
    await renderSettings('/setting?section=reading', false, {
      setup(ctx) {
        registerSettingsItem(ctx, {
          id: 'toolbar-custom',
          groupId: 'reading',
          order: 5,
          component: ToolbarCustom,
          ownHeading: true,
        })
      },
    })

    const translation = await screen.findByRole('heading', { name: 'Paper translation' })
    const custom = await screen.findByRole('heading', { name: 'Toolbar customization' })
    const fontSize = await screen.findByRole('heading', { name: 'Paper text size' })
    expect(fontSize.compareDocumentPosition(custom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(custom.compareDocumentPosition(translation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const user = userEvent.setup()
    await user.click(tab('Models'))
    expect(screen.queryByRole('heading', { name: 'Toolbar customization' })).not.toBeInTheDocument()
    expect(screen.getByText('Toolbar customization', { hidden: true })).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Reading & toolbars' }))
    expect(await screen.findByRole('heading', { name: 'Toolbar customization' })).toBeInTheDocument()
  })

  it.each([
    ['account', 'Account', 'Export data'],
    ['models', 'Models', 'Endpoint'],
    ['reading', 'Reading & toolbars', 'Paper translation'],
    ['ai', 'AI behavior', 'Chat instruction'],
    ['agents', 'External agents', 'Access tokens'],
    ['plugins', 'Plugins', 'Plugins'],
    ['shares', 'Shares', 'Shared by me'],
  ])('renders the %s group directly from its URL', async (section, label, heading) => {
    await renderSettings(`/setting?section=${section}`)

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe(`?section=${section}`)
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument()
  })

  it.each([
    ['/setting', '?section=models', '', 'Models'],
    ['/setting?tab=model', '?section=models', '', 'Models'],
    ['/setting?tab=defaults', '?section=models', '#defaults', 'Models'],
    ['/setting?tab=translation', '?section=reading', '#translation', 'Reading & toolbars'],
    ['/setting?tab=reading', '?section=reading', '', 'Reading & toolbars'],
    ['/setting?tab=chat', '?section=ai', '', 'AI behavior'],
    ['/setting#account', '?section=account', '', 'Account'],
    ['/setting?section=provider', '?section=models', '', 'Models'],
    ['/setting#toolbar', '?section=reading', '#toolbars', 'Reading & toolbars'],
    ['/setting?section=reading#defaults', '?section=reading', '', 'Reading & toolbars'],
  ])('redirects the legacy settings location %s to its target', async (entry, search, hash, label) => {
    await renderSettings(entry)

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page')
    await waitFor(() => expect(locationState).toMatchObject({ search, hash }))
  })

  it('moves between groups with arrow, Home and End keys', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=account')

    const accountLink = screen.getByRole('link', { name: 'Account' })
    const modelsLink = tab('Models')
    const sharesLink = screen.getByRole('link', { name: 'Shares' })
    accountLink.focus()
    await user.keyboard('{ArrowRight}')

    expect(modelsLink).toHaveFocus()
    expect(modelsLink).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=models')

    await user.keyboard('{End}')
    expect(sharesLink).toHaveFocus()
    expect(sharesLink).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=shares')

    await user.keyboard('{Home}')
    expect(accountLink).toHaveFocus()
    expect(accountLink).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=account')

    await user.keyboard('{ArrowLeft}')
    expect(sharesLink).toHaveFocus()
    expect(sharesLink).toHaveAttribute('aria-current', 'page')
  })

  it('reloads the shares list each time its group is opened', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=shares')
    expect(await screen.findByText('No shared notes yet')).toBeVisible()
    expect(mockListShares).toHaveBeenCalledTimes(1)

    await user.click(tab('Models'))
    expect(screen.queryByRole('heading', { name: 'Shared by me' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Shares' }))
    expect(await screen.findByRole('heading', { name: 'Shared by me' })).toBeInTheDocument()
    expect(mockListShares).toHaveBeenCalledTimes(2)
  })

  it('switches groups with browser history back and forward', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=account', true)

    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('aria-current', 'page')
    await user.click(tab('Models'))
    await user.click(screen.getByRole('link', { name: 'Reading & toolbars' }))
    expect(screen.getByRole('link', { name: 'Reading & toolbars' })).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=reading')

    await user.click(screen.getByRole('button', { name: 'History back' }))
    expect(tab('Models')).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=models')

    await user.click(screen.getByRole('button', { name: 'History back' }))
    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=account')

    await user.click(screen.getByRole('button', { name: 'History forward' }))
    expect(tab('Models')).toHaveAttribute('aria-current', 'page')
    expect(locationState.search).toBe('?section=models')
  })

  it('shows the read-only model catalog to hosted regular users', async () => {
    mockLocalAuthMode = false
    mockIsAdmin = false
    await renderSettings()

    expect(await screen.findByRole('heading', { name: 'Available models' })).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Local codexProxy' })).getByText('gpt-5.5')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Endpoint' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New endpoint' })).not.toBeInTheDocument()
  })

  it('shows the built-in endpoint editor to the hosted administrator', async () => {
    mockLocalAuthMode = false
    mockIsAdmin = true
    await renderSettings()

    expect(await screen.findByRole('heading', { name: 'Endpoint' })).toBeInTheDocument()
    expect(
      screen.getByText('The built-in endpoint serves every user; its key and address stay on the backend.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New endpoint' })).not.toBeInTheDocument()
  })

  it('renders the account group in the hosted edition', async () => {
    mockLocalAuthMode = false
    mockIsAdmin = false
    await renderSettings('/setting?section=account')

    expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('heading', { name: 'Export data' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Delete account' })).toBeInTheDocument()
    await waitFor(() => expect(mockGetAccountDeletion).toHaveBeenCalled())
  })

  it('renders the reading and toolbar group in the hosted edition', async () => {
    mockLocalAuthMode = false
    mockIsAdmin = false
    await renderSettings('/setting?section=reading')

    expect(screen.getByRole('link', { name: 'Reading & toolbars' })).toHaveAttribute('aria-current', 'page')
    expect(await screen.findByRole('heading', { name: 'Paper translation' })).toBeInTheDocument()
    expect(await screen.findByLabelText('Translate tables')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Paper text size' })).toBeInTheDocument()
  })

  it('renders the AI behavior group in the hosted edition', async () => {
    mockLocalAuthMode = false
    mockIsAdmin = false
    await renderSettings('/setting?section=ai')

    expect(screen.getByRole('link', { name: 'AI behavior' })).toHaveAttribute('aria-current', 'page')
    expect(await screen.findByRole('heading', { name: 'Chat instruction' })).toBeInTheDocument()
    expect(await screen.findByRole('textbox', { name: 'Chat instruction' })).toHaveValue('Be concise.')
  })

  it('updates the shared reading font size from the reading group', async () => {
    const user = userEvent.setup()
    await renderSettings('/setting?section=reading')

    expect(screen.getByRole('heading', { name: 'Paper text size' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Increase font size' }))
    expect(window.localStorage.getItem('paper-reader-font-size')).toBe('16')
    expect(screen.getByRole('button', { name: 'Reset font size to 15px' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reset font size to 15px' }))
    expect(window.localStorage.getItem('paper-reader-font-size')).toBe('15')
  })

  describe('AI behavior section', () => {
    it('loads the user instruction on section activation and saves changes', async () => {
      mockSaveChatInstruction.mockResolvedValueOnce({
        instruction: 'Use examples.',
        default_instruction: 'Default instruction.',
        is_custom: true,
        max_length: 200,
      })
      const user = userEvent.setup()
      await renderSettings()

      const aiLink = screen.getByRole('link', { name: 'AI behavior' })
      expect(aiLink).not.toHaveAttribute('aria-current')
      await user.click(aiLink)

      const textarea = await screen.findByRole('textbox', { name: 'Chat instruction' })
      expect(textarea).toHaveValue('Be concise.')
      // An untouched default stays quiet: no copy of it, no reset, no count and nothing to save.
      expect(screen.queryByText(/Default instruction\./)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reset to default' })).not.toBeInTheDocument()
      expect(screen.queryByText(/\/200$/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
      expect(aiLink).toHaveAttribute('aria-current', 'page')
      expect(locationState.search).toBe('?section=ai')

      await user.clear(textarea)
      await user.type(textarea, 'Use examples.')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(mockSaveChatInstruction).toHaveBeenCalledWith('Use examples.'))
      expect(await screen.findByRole('status')).toHaveTextContent('Chat instruction saved.')
      expect(textarea).toHaveValue('Use examples.')
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
      expect(screen.getByText(/Default instruction\./)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Reset to default' })).toBeEnabled()
    })

    it('keeps an unsaved chat instruction draft across group switches', async () => {
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('link', { name: 'AI behavior' }))
      const textarea = await screen.findByRole('textbox', { name: 'Chat instruction' })
      await user.clear(textarea)
      await user.type(textarea, 'Draft instruction.')
      await user.click(tab('Models'))
      await user.click(screen.getByRole('link', { name: 'AI behavior' }))

      expect(await screen.findByRole('textbox', { name: 'Chat instruction' })).toHaveValue('Draft instruction.')
      expect(mockGetChatInstruction).toHaveBeenCalledTimes(1)
      expect(mockSaveChatInstruction).not.toHaveBeenCalled()
    })

    it('finishes loading the instruction when the user switches groups before it arrives', async () => {
      let resolveInstruction!: (value: {
        instruction: string
        default_instruction: string
        is_custom: boolean
        max_length: number
      }) => void
      mockGetChatInstruction.mockReturnValueOnce(new Promise((resolve) => {
        resolveInstruction = resolve
      }))
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('link', { name: 'AI behavior' }))
      await user.click(tab('Models'))
      await act(async () => {
        resolveInstruction({
          instruction: 'Loaded later.',
          default_instruction: 'Default instruction.',
          is_custom: true,
          max_length: 200,
        })
      })
      await user.click(screen.getByRole('link', { name: 'AI behavior' }))

      expect(await screen.findByRole('textbox', { name: 'Chat instruction' })).toHaveValue('Loaded later.')
      expect(mockGetChatInstruction).toHaveBeenCalledTimes(1)
    })

    it('resets the instruction to the server default', async () => {
      mockGetChatInstruction.mockResolvedValueOnce({
        instruction: 'Use examples.',
        default_instruction: 'Answer clearly.',
        is_custom: true,
        max_length: 200,
      })
      mockResetChatInstruction.mockResolvedValueOnce({
        instruction: 'Answer clearly.',
        default_instruction: 'Answer clearly.',
        is_custom: false,
        max_length: 200,
      })
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('link', { name: 'AI behavior' }))
      const textarea = await screen.findByRole('textbox', { name: 'Chat instruction' })
      await user.click(screen.getByRole('button', { name: 'Reset to default' }))

      await waitFor(() => expect(mockResetChatInstruction).toHaveBeenCalledTimes(1))
      expect(textarea).toHaveValue('Answer clearly.')
      expect(await screen.findByRole('status')).toHaveTextContent('Chat instruction reset to default.')
      expect(screen.queryByRole('button', { name: 'Reset to default' })).not.toBeInTheDocument()
    })

    it('disables saving an empty or over-limit instruction', async () => {
      mockGetChatInstruction.mockResolvedValueOnce({
        instruction: 'short',
        default_instruction: 'Default instruction.',
        is_custom: false,
        max_length: 10,
      })
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('link', { name: 'AI behavior' }))
      const textarea = await screen.findByRole('textbox', { name: 'Chat instruction' })
      const saveButton = screen.getByRole('button', { name: 'Save' })

      await user.clear(textarea)
      expect(saveButton).toBeDisabled()

      fireEvent.change(textarea, { target: { value: 'x'.repeat(8) } })
      expect(screen.queryByText('8/10')).not.toBeInTheDocument()
      fireEvent.change(textarea, { target: { value: 'x'.repeat(9) } })
      expect(screen.getByText('9/10')).toBeInTheDocument()
      expect(saveButton).toBeEnabled()

      fireEvent.change(textarea, { target: { value: 'x'.repeat(11) } })
      expect(screen.getByText('11/10')).toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent('Keep it within 10 characters.')
      expect(saveButton).toBeDisabled()
    })

    it('shows a load error and retries', async () => {
      mockGetChatInstruction.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
        instruction: 'Be concise.',
        default_instruction: 'Default instruction.',
        is_custom: false,
        max_length: 200,
      })
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('link', { name: 'AI behavior' }))
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Could not load chat instruction.')

      await user.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('textbox', { name: 'Chat instruction' })).toHaveValue('Be concise.')
    })

    it('reports a save error', async () => {
      mockSaveChatInstruction.mockRejectedValueOnce(new Error('offline'))
      const user = userEvent.setup()
      await renderSettings()

      await user.click(screen.getByRole('link', { name: 'AI behavior' }))
      await user.type(await screen.findByRole('textbox', { name: 'Chat instruction' }), ' Use examples.')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Could not save chat instruction.')
    })
  })
})
