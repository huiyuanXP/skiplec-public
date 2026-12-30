import { createLocaleI18n, fetchError, modelErrorCases } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { EndpointSettings } from './EndpointSettings'
import type { EndpointConfig } from '../../services/api'

// Every mock member lives at module level: identities the component feeds into
// useCallback/useEffect dependencies must stay stable across renders.
const mockSetEndpoint = vi.fn()
const mockSaveEndpoint = vi.fn()
const mockTestEndpoint = vi.fn()
const mockLoadEndpointModels = vi.fn()
const mockDeleteEndpoint = vi.fn()
const mockSetEndpointEnabled = vi.fn()
const mockReorderEndpoints = vi.fn()
const mockRefreshEndpoints = vi.fn()

let platformEndpoint: EndpointConfig | null
let endpointsState: EndpointConfig[] = []
let endpointModelsState: { id: string; name: string }[] = []
let modelsErrorState: string | null = null
const endpointStatusState: Record<string, unknown> = {}

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => { await i18n.changeLanguage('en') })

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>()
  return { ...actual, DndContext: (props: { children?: ReactNode }) => <>{props.children}</> }
})

const mockNotify = vi.fn()
const mockRestore = vi.fn()
const mockProfiles = vi.fn()
const mockDefaults = vi.fn()
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: mockNotify }),
}))
vi.mock('../../services/api', () => ({
  apiService: { restoreTrashItem: (...args: unknown[]) => mockRestore(...args), listTrash: async () => [] },
}))
vi.mock('../../contexts/ProfilesContext', () => ({ useProfiles: () => mockProfiles() }))
vi.mock('../../contexts/ModelDefaultsContext', () => ({ useOptionalModelDefaults: () => mockDefaults() }))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => ({ refreshEndpoints: mockRefreshEndpoints }),
  useEndpointConfig: () => ({
    endpointId: endpointsState[0]?.endpoint_id ?? '',
    endpoints: endpointsState,
    activeEndpoint: endpointsState[0] ?? null,
    availableModels: endpointModelsState,
    modelsError: modelsErrorState,
    setEndpoint: mockSetEndpoint,
    saveEndpoint: mockSaveEndpoint,
    testEndpoint: mockTestEndpoint,
    loadEndpointModels: mockLoadEndpointModels,
    deleteEndpoint: mockDeleteEndpoint,
    setEndpointEnabled: mockSetEndpointEnabled,
    reorderEndpoints: mockReorderEndpoints,
    endpointStatus: endpointStatusState,
    isLoading: false,
    configStatus: 'ready',
    refreshEndpoints: mockRefreshEndpoints,
  }),
}))

describe('EndpointSettings for the hosted administrator', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    modelsErrorState = null
    platformEndpoint = {
      endpoint_id: 'builtin',
      display_name: '内置',
      driver: 'openai_chat',
      base_url: 'https://platform.test/v1',
      models_url: '',
      default_model: 'gpt-4o-mini',
      model_ids: ['gpt-4o-mini'],
      max_output_tokens: 4096,
      is_active: true,
      is_system: true,
      api_key_configured: true,
      api_key_hint: '3456',
    }
    endpointsState = [platformEndpoint]
    endpointModelsState = [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini' }]
    mockLoadEndpointModels.mockResolvedValue([{ id: 'gpt-4o-mini', name: 'gpt-4o-mini' }])
    mockSaveEndpoint.mockResolvedValue(platformEndpoint)
  })

  it.each(modelErrorCases)('explains the connection result before appending latency: %s', async (message, expected) => {
    await i18n.changeLanguage('zh')
    mockTestEndpoint.mockResolvedValueOnce({ success: false, message, latency_ms: 42 })
    render(<EndpointSettings hostedAdmin />)
    await userEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect((await screen.findByRole('alert')).textContent).toBe(expected + ' · 42 ms')
  })

  it('translates a rejected save on language change', async () => {
    mockSaveEndpoint.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<EndpointSettings hostedAdmin />)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to fetch. Check your network connection, then try again.')
    await act(async () => { await i18n.changeLanguage('zh') })
    expect(alert).toHaveTextContent(fetchError[1])
  })

  it('passes catalog errors with colons intact to the models panel', async () => {
    await i18n.changeLanguage('zh')
    mockLoadEndpointModels.mockRejectedValueOnce(new Error('vendor: no response'))
    render(<EndpointSettings hostedAdmin />)
    expect(await screen.findByText('vendor: no response')).toBeVisible()
  })

  it('keeps the built-in name read-only and drops the picker visibility switch', () => {
    render(<EndpointSettings hostedAdmin />)

    const displayName = screen.getByLabelText('Display name')
    expect(displayName).toHaveProperty('readOnly', true)
    expect(screen.getByText('builtin', { selector: 'code' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Endpoint ID')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New endpoint' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Trash' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete endpoint' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Show in model pickers' })).not.toBeInTheDocument()
    // The built-in endpoint speaks OpenAI-compatible completions end to end; the driver is fixed.
    expect(screen.queryByLabelText('Driver')).not.toBeInTheDocument()
    expect(screen.getByText('OpenAI-compatible')).toBeInTheDocument()
    expect(screen.getByLabelText('Max output tokens')).toHaveValue(4096)
  })

  it('saves the platform max output tokens', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings hostedAdmin />)

    const input = screen.getByLabelText('Max output tokens')
    await user.clear(input)
    await user.type(input, '8192')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toBeInTheDocument()

    expect(mockSaveEndpoint).toHaveBeenCalledTimes(1)
    expect(mockSaveEndpoint.mock.calls[0][0].max_output_tokens).toBe(8192)
  })

  it('offers the stored key for explicit clearing and sends an empty key when cleared', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings hostedAdmin />)

    const clearSwitch = screen.getByRole('switch', { name: 'Clear stored key' })
    expect(clearSwitch).not.toBeChecked()
    await user.click(clearSwitch)
    expect(clearSwitch).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toBeInTheDocument()

    expect(mockSaveEndpoint).toHaveBeenCalledTimes(1)
    expect(mockSaveEndpoint.mock.calls[0][0].api_key).toBe('')
  })

  it('keeps the stored key when the key field is left blank', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings hostedAdmin />)

    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toBeInTheDocument()

    expect(mockSaveEndpoint).toHaveBeenCalledTimes(1)
    expect(mockSaveEndpoint.mock.calls[0][0].api_key).toBeUndefined()
  })

  it('names the missing key decision before an origin change is sent', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings hostedAdmin />)

    await user.clear(screen.getByLabelText('Base URL'))
    await user.type(screen.getByLabelText('Base URL'), 'https://next.test/v1')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(mockSaveEndpoint).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/Enter a new key or clear/)
  })

  it('names the missing key decision when the endpoint is cleared', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings hostedAdmin />)

    await user.clear(screen.getByLabelText('Base URL'))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(mockSaveEndpoint).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/Enter a new key or clear/)
  })

  it('shows only the failure and a retry, never a submittable form, while the built-in row is missing', async () => {
    platformEndpoint = null
    endpointsState = []
    endpointModelsState = []
    modelsErrorState = 'Failed to load endpoint configuration.'
    const user = userEvent.setup()
    render(<EndpointSettings hostedAdmin />)

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Failed to load endpoint configuration.')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(mockRefreshEndpoints).toHaveBeenCalledTimes(1)

    // An unread server configuration must stay protected: no form fields, no save.
    expect(screen.queryByLabelText('Endpoint ID')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })

  it('says what a missing key means beside the key field', () => {
    platformEndpoint = { ...(platformEndpoint as EndpointConfig), api_key_configured: false, api_key_hint: '' }
    endpointsState = [platformEndpoint]
    render(<EndpointSettings />)

    expect(screen.getByPlaceholderText('Paste API key')).toHaveAccessibleDescription(/Model calls fail without a key/)
  })

  it('offers a new endpoint where the list would be when there is none', async () => {
    endpointsState = []
    const user = userEvent.setup()
    render(<EndpointSettings />)

    expect(screen.getByText('No endpoint yet')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New endpoint' }))
    expect(screen.getByLabelText('Endpoint templates')).toHaveFocus()
  })

  it('keeps the whole name readable beside its tags', () => {
    platformEndpoint = { ...(platformEndpoint as EndpointConfig), display_name: 'Local codexProxy', api_key_configured: false }
    endpointsState = [platformEndpoint]
    render(<EndpointSettings />)

    const row = screen.getByRole('button', { name: /^Local codexProxy/ })
    expect(row).toHaveClass('flex-wrap')
    expect(within(row).getByText('Local codexProxy')).toHaveClass('break-words')
    expect(within(row).getByText('Local codexProxy')).not.toHaveClass('truncate')
    expect(within(row).getByText('Missing key')).toBeInTheDocument()
    expect(within(row).getByText('Default')).toBeInTheDocument()
  })

  it('keeps the picker visibility switch in the self-hosted edition', () => {
    render(<EndpointSettings />)

    expect(screen.getByRole('switch', { name: 'Show in model pickers' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Clear stored key' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Max output tokens')).not.toBeInTheDocument()
  })
})

describe('Self-hosted endpoints', () => {
  const current: EndpointConfig = {
    endpoint_id: 'mine', display_name: 'Mine', driver: 'openai_chat', base_url: 'https://mine.test/v1',
    models_url: '', default_model: 'm', model_ids: ['m'], api_key_configured: true, is_system: false, is_active: true,
  }
  const router = {
    ...current, endpoint_id: 'openrouter', display_name: 'OpenRouter', is_system: true, is_active: false,
    api_key_configured: false, model_ids: [], default_model: 'openrouter/auto', base_url: 'https://openrouter.ai/api/v1',
  }
  const ready = { ...current, endpoint_id: 'ready', display_name: 'Ready', is_active: false }

  beforeEach(() => {
    vi.clearAllMocks()
    endpointsState = [current, router, ready]
    endpointModelsState = [{ id: 'm', name: 'Model' }]
    mockLoadEndpointModels.mockResolvedValue(endpointModelsState)
    mockSaveEndpoint.mockImplementation(async (request) => {
      const saved = { ...current, ...request }
      endpointsState = [...endpointsState.filter((item) => item.endpoint_id !== saved.endpoint_id), saved]
      return saved
    })
    mockProfiles.mockReturnValue({ profiles: [], loading: false, error: null })
    mockDefaults.mockReturnValue({ defaults: {}, loading: false, error: null })
  })

  it('saves a custom endpoint with the same id after a lost response', async () => {
    const user = userEvent.setup()
    mockSaveEndpoint.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<EndpointSettings />)
    await user.click(screen.getByRole('button', { name: 'New endpoint' }))
    await user.type(screen.getByLabelText('Display name'), 'Private')
    await user.type(screen.getByLabelText('Base URL'), 'https://proxy.test/v1')
    await user.type(screen.getByLabelText('API Key'), 'fake-key')
    await user.click(screen.getByRole('button', { name: 'Responses API' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/network/)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(mockSaveEndpoint).toHaveBeenCalledTimes(2)
    const request = mockSaveEndpoint.mock.calls[0][0]
    expect(request).toMatchObject({
      endpoint_id: expect.stringMatching(/^endpoint-[0-9a-f]{8}$/),
      display_name: 'Private', driver: 'openai_responses', api_key: 'fake-key', base_url: 'https://proxy.test/v1',
    })
    expect(mockSaveEndpoint.mock.calls[1][0]).toEqual(request)
    expect(await screen.findByText(request.endpoint_id, { selector: 'code' })).toBeVisible()
  })

  it('asks for the New API address and prefills the Responses API for Codex proxy', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings />)
    await user.click(screen.getByRole('button', { name: 'New endpoint' }))
    const templates = screen.getByLabelText('Endpoint templates')
    await user.selectOptions(templates, 'newapi')
    expect(screen.getByPlaceholderText('Enter your own service URL')).toHaveValue('')
    await user.selectOptions(templates, 'codex-proxy')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(mockSaveEndpoint).toHaveBeenCalledWith(expect.objectContaining({
      endpoint_id: expect.stringMatching(/^codex-proxy-[0-9a-f]{8}$/),
      driver: 'openai_responses', base_url: 'http://host.docker.internal:8080/v1',
    }))
  })

  it.each(['clear', 'replace', 'keep'])('requires a key decision at all save buttons and lets users %s', async (choice) => {
    const user = userEvent.setup()
    mockLoadEndpointModels.mockResolvedValueOnce([])
    render(<EndpointSettings />)
    const url = screen.getByLabelText('Base URL')
    await user.clear(url)
    await user.type(url, 'https://other.test/v1')
    expect(screen.getByLabelText('API Key')).toHaveAccessibleDescription(/Enter a new key/)
    for (const name of ['Save', 'Save and set as default', 'Save endpoint and retry']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    if (choice === 'clear') await user.click(screen.getByRole('switch', { name: 'Clear stored key' }))
    if (choice === 'replace') await user.type(screen.getByLabelText('API Key'), 'new-fake')
    if (choice === 'keep') {
      await user.clear(url)
      await user.type(url, 'https://mine.test/v2')
    }
    await user.click(screen.getByRole('button', { name: 'Responses API' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(mockSaveEndpoint).toHaveBeenCalledWith(expect.objectContaining({
      driver: 'openai_responses',
      api_key: choice === 'clear' ? '' : choice === 'replace' ? 'new-fake' : undefined,
    }))
  })

  it('keeps OpenRouter editable except for identity, with Trash accessible even as the only endpoint', async () => {
    const user = userEvent.setup()
    endpointsState = [{ ...router, is_active: true }]
    render(<EndpointSettings />)
    expect(screen.getByLabelText('Display name')).toHaveProperty('readOnly', true)
    expect(screen.getByText('OpenAI-compatible')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Responses API' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete endpoint' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Base URL')).toHaveProperty('readOnly', false)
    await user.type(screen.getByLabelText('API Key'), 'fake')
    await user.click(await screen.findByRole('checkbox', { name: 'Model' }))
    await user.click(screen.getByRole('button', { name: 'Save and set as default' }))
    expect(mockSaveEndpoint).toHaveBeenCalledWith(expect.objectContaining({
      endpoint_id: 'openrouter', driver: 'openai_chat', api_key: 'fake', is_active: true, model_ids: ['m'],
    }))
    await user.click(screen.getByRole('button', { name: 'Trash' }))
    expect(await screen.findByRole('dialog', { name: 'Trash' })).toHaveTextContent('Trash is empty')
  })

  it('shows affected profiles and saved defaults, transfers the default, then restores it on undo', async () => {
    const user = userEvent.setup()
    mockProfiles.mockReturnValue({
      profiles: [{ name: 'My profile', endpoint_id: 'mine' }, { name: 'Unrelated', endpoint_id: 'ready' }],
    })
    mockDefaults.mockReturnValue({
      defaults: {
        chat: { source: 'saved', endpoint_id: 'mine' },
        translation: { source: 'fallback', endpoint_id: 'ready', invalidated: { endpoint_id: 'mine' } },
        note_generation: { source: 'fallback', endpoint_id: 'mine' },
      },
    })
    render(<EndpointSettings />)
    await user.click(screen.getByRole('button', { name: 'Delete endpoint' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete endpoint' })
    expect(dialog).toHaveTextContent('My profile')
    expect(dialog).not.toHaveTextContent('Unrelated')
    expect(dialog).toHaveTextContent('Chat')
    expect(dialog).toHaveTextContent('Translation')
    expect(dialog).not.toHaveTextContent('Note generation')
    expect(within(dialog).getByLabelText('New default endpoint')).toHaveValue('ready')
    expect(mockDeleteEndpoint).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(mockDeleteEndpoint).toHaveBeenCalledWith('mine', 'ready')
    const undo = mockNotify.mock.calls[0][3]
    expect(undo.label).toBe('Undo')
    await act(async () => { await undo.onClick() })
    expect(mockRestore).toHaveBeenCalledWith('endpoint', 'mine')
    expect(mockRefreshEndpoints).toHaveBeenCalledTimes(1)
    expect(mockSetEndpoint).toHaveBeenCalledWith('mine')
    expect(screen.getByText('Endpoint restored.')).toBeVisible()
  })

  it('waits for references, then allows deletion with a warning if the read failed', async () => {
    const user = userEvent.setup()
    mockDefaults.mockReturnValue({ loading: true, defaults: null })
    const view = render(<EndpointSettings />)
    await user.click(screen.getByRole('button', { name: 'Delete endpoint' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/Loading affected/)).toBeVisible()
    expect(dialog.getByRole('button', { name: 'Delete' })).toBeDisabled()
    mockDefaults.mockReturnValue({ loading: false, defaults: null, error: 'offline' })
    view.rerender(<EndpointSettings />)
    expect(dialog.getByRole('alert')).toHaveTextContent(/can still continue/)
    await user.click(dialog.getByRole('button', { name: 'Delete' }))
    expect(mockDeleteEndpoint).toHaveBeenCalledWith('mine', 'ready')
  })

  it('says whether the connection test sends the selected model a request', async () => {
    const user = userEvent.setup()
    render(<EndpointSettings />)

    expect(screen.getByText('Checks only the connection and model catalog, free of charge.')).toBeVisible()
    await user.selectOptions(screen.getByLabelText('Probe model'), 'm')
    expect(screen.getByText('Sends the selected model one request and may incur charges.')).toBeVisible()
    expect(screen.queryByText('Checks only the connection and model catalog, free of charge.')).not.toBeInTheDocument()
  })

  it('shows the connection test cost hint in Chinese', async () => {
    await i18n.changeLanguage('zh')
    const user = userEvent.setup()
    render(<EndpointSettings />)

    expect(screen.getByText('只检查连接和模型目录，免费。')).toBeVisible()
    await user.selectOptions(screen.getByLabelText('探测模型'), 'm')
    expect(screen.getByText('会向所选模型发送一次请求，可能产生费用。')).toBeVisible()
  })

  it('falls back to the first alternative and enables the chosen disabled endpoint on confirmation', async () => {
    const user = userEvent.setup()
    endpointsState = [current, router, { ...ready, enabled: false }]
    render(<EndpointSettings />)
    const toggle = screen.getByRole('switch', { name: 'Show in model pickers' })
    await user.click(toggle)
    expect(toggle).toBeChecked()
    const dialog = within(screen.getByRole('dialog', { name: 'Disable endpoint' }))
    const choice = dialog.getByLabelText('New default endpoint')
    expect(choice).toHaveValue('openrouter')
    await user.selectOptions(choice, 'Ready (will be enabled)')
    expect(mockSetEndpointEnabled).not.toHaveBeenCalled()
    await user.click(dialog.getByRole('button', { name: 'Disable' }))
    expect(mockSetEndpointEnabled).toHaveBeenCalledWith('mine', false, 'ready')
  })
})
