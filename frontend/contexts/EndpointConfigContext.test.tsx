import { createLocaleI18n, fetchError } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EndpointConfigProvider, useEndpointConfig } from './EndpointConfigContext'
import { EndpointSettings } from '../pages/Settings/EndpointSettings'

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => { await i18n.changeLanguage('en') })

const mockGetEndpointConfigs = vi.fn()
const mockGetEndpointModels = vi.fn()
const mockSaveEndpointConfig = vi.fn()
const mockSetEndpointEnabled = vi.fn()
const mockReorderEndpointConfigs = vi.fn()
const mockTestEndpointConnection = vi.fn()
const mockDeleteEndpointConfig = vi.fn()
const mockUseAuth = vi.fn()

vi.mock('../services/api', () => ({
  apiService: {
    getEndpointConfigs: (...args: unknown[]) => mockGetEndpointConfigs(...args),
    getEndpointModels: (...args: unknown[]) => mockGetEndpointModels(...args),
    saveEndpointConfig: (...args: unknown[]) => mockSaveEndpointConfig(...args),
    activateEndpointConfig: vi.fn(),
    testEndpointConnection: (...args: unknown[]) => mockTestEndpointConnection(...args),
    setEndpointEnabled: (...args: unknown[]) => mockSetEndpointEnabled(...args),
    reorderEndpointConfigs: (...args: unknown[]) => mockReorderEndpointConfigs(...args),
    deleteEndpointConfig: (...args: unknown[]) => mockDeleteEndpointConfig(...args),
  },
}))

vi.mock('./ProfilesContext', () => ({ useProfiles: () => ({ profiles: [], loading: false, error: null }) }))
vi.mock('../components/NotificationSystem', () => ({ useTaskNotifications: () => ({ notifySuccess: vi.fn() }) }))

let mockIsLocalMode = false

vi.mock('./AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockIsLocalMode
  },
  useAuth: () => mockUseAuth(),
}))

const alphaEndpoint = {
  endpoint_id: 'alpha',
  display_name: 'Alpha',
  driver: 'openai_responses' as const,
  base_url: 'http://alpha.test/v1',
  models_url: '',
  default_model: 'alpha-model',
  model_ids: ['not-the-default'],
  is_active: true,
  is_system: false,
  api_key_configured: true,
}

const betaEndpoint = {
  ...alphaEndpoint,
  endpoint_id: 'beta',
  display_name: 'Beta',
  base_url: 'http://beta.test/v1',
  default_model: 'beta-model',
}

function Probe(): JSX.Element {
  const { endpointId, availableModels, config, saveEndpoint } = useEndpointConfig()
  return (
    <>
      <output>{`${endpointId}:${availableModels[0]?.id ?? 'none'}:${config.selectedModels.join(',') || 'none'}`}</output>
      <button
        type="button"
        onClick={() =>
          void saveEndpoint({
            endpoint_id: 'beta',
            display_name: 'Beta',
            driver: 'openai_responses',
            base_url: 'http://beta.test/v1',
            models_url: '',
            default_model: 'beta-model',
            model_ids: [],
            is_active: true,
          })
        }
      >
        Save beta
      </button>
    </>
  )
}

describe('EndpointConfigProvider', () => {
  beforeEach(() => {
    mockIsLocalMode = false
    vi.clearAllMocks()
    mockUseAuth.mockReturnValue({
      user: { username: 'alice', role: 'user', email: null, displayName: 'Alice' },
      isLoading: false,
    })
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'alpha', endpoints: [alphaEndpoint] })
    mockGetEndpointModels.mockImplementation(async (endpointId: string) => ({
      models: [{ id: `${endpointId}-model`, name: `${endpointId}-model` }],
    }))
    mockSaveEndpointConfig.mockResolvedValue(betaEndpoint)
  })

  it('waits for the backend-authenticated user before loading endpoints', async () => {
    mockUseAuth.mockReturnValue({ user: null, isLoading: true })

    const { rerender } = render(
      <EndpointConfigProvider>
        <Probe />
      </EndpointConfigProvider>,
    )

    expect(mockGetEndpointConfigs).not.toHaveBeenCalled()

    mockUseAuth.mockReturnValue({
      user: { username: 'alice', role: 'user', email: null, displayName: 'Alice' },
      isLoading: false,
    })
    rerender(
      <EndpointConfigProvider>
        <Probe />
      </EndpointConfigProvider>,
    )

    await waitFor(() => expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(1))
  })

  it('reads the endpoints once per account while its other details change', async () => {
    mockGetEndpointConfigs.mockResolvedValue({ endpoints: [alphaEndpoint], active_endpoint_id: 'alpha' })
    mockUseAuth.mockReturnValue({ user: { username: 'alice', deletionPurgeAfter: null }, isLoading: false })
    const { rerender } = render(<EndpointConfigProvider><Probe /></EndpointConfigProvider>)
    await waitFor(() => expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(1))

    mockUseAuth.mockReturnValue({ user: { username: 'alice', displayName: 'Al' }, isLoading: false })
    rerender(<EndpointConfigProvider><Probe /></EndpointConfigProvider>)
    await act(async () => {})
    expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(1)

    mockUseAuth.mockReturnValue({ user: { username: 'bob' }, isLoading: false })
    rerender(<EndpointConfigProvider><Probe /></EndpointConfigProvider>)
    await waitFor(() => expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(2))
  })

  it('publishes a newly active endpoint and its models atomically', async () => {
    let resolveBetaModels!: (value: { models: { id: string; name: string }[] }) => void
    const betaModels = new Promise<{ models: { id: string; name: string }[] }>((resolve) => {
      resolveBetaModels = resolve
    })
    mockGetEndpointModels.mockImplementation((endpointId: string) =>
      endpointId === 'beta'
        ? betaModels
        : Promise.resolve({ models: [{ id: 'alpha-model', name: 'alpha-model' }] }),
    )

    const user = userEvent.setup()
    render(
      <EndpointConfigProvider>
        <Probe />
      </EndpointConfigProvider>,
    )

    expect(await screen.findByText('alpha:alpha-model:not-the-default')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save beta' }))
    await waitFor(() => expect(mockGetEndpointModels).toHaveBeenCalledWith('beta'))

    expect(screen.getByText('alpha:alpha-model:not-the-default')).toBeInTheDocument()

    resolveBetaModels({ models: [{ id: 'beta-model', name: 'beta-model' }] })
    expect(await screen.findByText('beta:beta-model:not-the-default')).toBeInTheDocument()
  })
})

function ManagementProbe(): JSX.Element {
  const { endpoints, chatModels, endpointStatus, testEndpoint, setEndpointEnabled, reorderEndpoints, saveEndpoint } =
    useEndpointConfig()
  return (
    <>
      <output aria-label="order">{endpoints.map((item) => item.endpoint_id).join(',')}</output>
      <output aria-label="models">{chatModels.map((model) => model.id).join(',')}</output>
      <output aria-label="names">{chatModels.map((model) => model.name).join(',')}</output>
      <output aria-label="status">{JSON.stringify(endpointStatus)}</output>
      <button type="button" onClick={() => void testEndpoint('alpha', 'm1').catch(() => undefined)}>
        Test alpha
      </button>
      <button type="button" onClick={() => void setEndpointEnabled('beta', false)}>
        Hide beta
      </button>
      <button type="button" onClick={() => void reorderEndpoints(['beta', 'alpha']).catch(() => undefined)}>
        Reorder
      </button>
      <button
        type="button"
        onClick={() =>
          void saveEndpoint({
            endpoint_id: 'beta',
            display_name: 'Beta renamed',
            driver: 'openai_responses',
            base_url: 'http://beta.test/v1',
            models_url: '',
            default_model: 'beta-model',
            model_ids: ['beta-model'],
            is_active: false,
          })
        }
      >
        Save beta
      </button>
    </>
  )
}

describe('endpoint management state', () => {
  const beta = { ...betaEndpoint, is_active: false, model_ids: ['beta-model'] }

  beforeEach(() => {
    vi.clearAllMocks()
    mockUseAuth.mockReturnValue({
      user: { username: 'alice', role: 'user', email: null, displayName: 'Alice' },
      isLoading: false,
    })
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'alpha', endpoints: [alphaEndpoint, beta] })
    mockGetEndpointModels.mockImplementation(async (endpointId: string) => ({
      models: [{ id: `${endpointId}-model`, name: `${endpointId}-model` }],
    }))
  })

  function renderProbe() {
    return render(
      <EndpointConfigProvider>
        <ManagementProbe />
      </EndpointConfigProvider>,
    )
  }

  it.each([false, true])('reloads the successor after deleting the default (lost response: %s)', async (lost) => {
    const { result } = renderHook(useEndpointConfig, { wrapper: EndpointConfigProvider })
    await waitFor(() => expect(result.current.endpointId).toBe('alpha'))
    if (lost) mockDeleteEndpointConfig.mockRejectedValueOnce(new Error('connection closed'))
    else mockDeleteEndpointConfig.mockResolvedValueOnce({ deleted: 'alpha', active_endpoint_id: 'beta' })
    mockGetEndpointConfigs.mockResolvedValueOnce({ active_endpoint_id: 'beta', endpoints: [betaEndpoint] })

    await act(() => result.current.deleteEndpoint('alpha', 'beta'))

    expect(mockDeleteEndpointConfig).toHaveBeenCalledWith('alpha', 'beta')
    expect(result.current.endpointId).toBe('beta')
    expect(result.current.endpoints).toEqual([betaEndpoint])
  })

  it.each([false, true])('propagates an unconfirmed deletion (reload failed: %s)', async (failed) => {
    const { result } = renderHook(useEndpointConfig, { wrapper: EndpointConfigProvider })
    await waitFor(() => expect(result.current.endpointId).toBe('alpha'))
    mockDeleteEndpointConfig.mockRejectedValueOnce(new Error('delete failed'))
    if (failed) mockGetEndpointConfigs.mockRejectedValueOnce(new Error('read failed'))
    await act(async () => {
      await expect(result.current.deleteEndpoint('beta')).rejects.toThrow('delete failed')
    })
    expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(2)
    expect(result.current.configStatus).toBe(failed ? 'failed' : 'ready')
  })

  it('reads the enabled successor when disabling the default', async () => {
    const { result } = renderHook(useEndpointConfig, { wrapper: EndpointConfigProvider })
    await waitFor(() => expect(result.current.endpointId).toBe('alpha'))
    const disabled = { ...alphaEndpoint, enabled: false, is_active: false }
    mockSetEndpointEnabled.mockResolvedValueOnce(disabled)
    mockGetEndpointConfigs.mockResolvedValueOnce({ active_endpoint_id: 'beta', endpoints: [disabled, betaEndpoint] })
    await act(async () => { await result.current.setEndpointEnabled('alpha', false, 'beta') })
    expect(mockSetEndpointEnabled).toHaveBeenCalledWith('alpha', false, 'beta')
    expect(result.current.endpointId).toBe('beta')
    expect(result.current.endpoints).toEqual([disabled, betaEndpoint])
  })

  it('keeps the result of the latest connection test for the session', async () => {
    mockTestEndpointConnection.mockResolvedValue({ success: true, message: 'ok', latency_ms: 87 })
    const user = userEvent.setup()
    renderProbe()
    await screen.findByLabelText('order')

    await user.click(screen.getByRole('button', { name: 'Test alpha' }))

    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText('status').textContent ?? '{}')).toEqual({
        alpha: { state: 'ok', latencyMs: 87, message: 'ok' },
      }),
    )
    expect(mockTestEndpointConnection).toHaveBeenCalledWith('alpha', 'm1')
  })

  it('records a failed test and a rejected request as errors', async () => {
    mockTestEndpointConnection
      .mockResolvedValueOnce({ success: false, message: '401 Unauthorized', latency_ms: 40 })
      .mockRejectedValueOnce(new Error('Network down'))
    const user = userEvent.setup()
    renderProbe()
    await screen.findByLabelText('order')

    await user.click(screen.getByRole('button', { name: 'Test alpha' }))
    await waitFor(() => expect(screen.getByLabelText('status')).toHaveTextContent('401 Unauthorized'))
    await user.click(screen.getByRole('button', { name: 'Test alpha' }))

    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText('status').textContent ?? '{}').alpha).toEqual({
        state: 'error',
        latencyMs: null,
        message: 'Network down',
      }),
    )
  })

  it('drops a disabled endpoint from the chat models', async () => {
    mockSetEndpointEnabled.mockResolvedValue({ ...beta, enabled: false })
    const user = userEvent.setup()
    renderProbe()
    await waitFor(() => expect(screen.getByLabelText('models')).toHaveTextContent('not-the-default,beta-model'))

    await user.click(screen.getByRole('button', { name: 'Hide beta' }))

    await waitFor(() => expect(screen.getByLabelText('models')).toHaveTextContent(/^not-the-default$/))
    expect(mockSetEndpointEnabled).toHaveBeenCalledWith('beta', false, undefined)
  })

  it('applies a new endpoint order immediately and reloads the list when saving it fails', async () => {
    mockReorderEndpointConfigs.mockRejectedValue(new Error('Server error'))
    const user = userEvent.setup()
    renderProbe()
    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta'))
    mockGetEndpointConfigs.mockClear()

    await user.click(screen.getByRole('button', { name: 'Reorder' }))

    expect(mockReorderEndpointConfigs).toHaveBeenCalledWith(['beta', 'alpha'])
    await waitFor(() => expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta'))
  })

  it('keeps the new order when saving it succeeds', async () => {
    mockReorderEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'alpha', endpoints: [beta, alphaEndpoint] })
    const user = userEvent.setup()
    renderProbe()
    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta'))

    await user.click(screen.getByRole('button', { name: 'Reorder' }))

    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('beta,alpha'))
  })

  it('drops the connection test result of a saved endpoint and keeps the others', async () => {
    mockTestEndpointConnection.mockResolvedValue({ success: false, message: '401 Unauthorized', latency_ms: 40 })
    mockSaveEndpointConfig.mockResolvedValue({ ...beta, display_name: 'Beta renamed' })
    const user = userEvent.setup()
    renderProbe()
    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta'))

    await user.click(screen.getByRole('button', { name: 'Test alpha' }))
    await waitFor(() => expect(screen.getByLabelText('status')).toHaveTextContent('401 Unauthorized'))
    await user.click(screen.getByRole('button', { name: 'Save beta' }))
    await waitFor(() => expect(mockSaveEndpointConfig).toHaveBeenCalled())
    expect(screen.getByLabelText('status')).toHaveTextContent('401 Unauthorized')

    mockSaveEndpointConfig.mockResolvedValue({ ...alphaEndpoint, is_active: false })
    await user.click(screen.getByRole('button', { name: 'Save beta' }))
    await waitFor(() => expect(screen.getByLabelText('status')).toHaveTextContent('{}'))
  })

  it('keeps the catalog of a newer save when the first read\'s model list answers late', async () => {
    let resolveFirst!: (value: { models: { id: string; name: string }[] }) => void
    mockGetEndpointModels.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve
      }),
    )
    mockSaveEndpointConfig.mockResolvedValue({ ...beta, is_active: true })
    const user = userEvent.setup()
    renderProbe()
    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta'))

    await user.click(screen.getByRole('button', { name: 'Save beta' }))
    await waitFor(() => expect(screen.getByLabelText('models')).toHaveTextContent('beta-model,not-the-default'))
    await act(async () => {
      resolveFirst({ models: [{ id: 'beta-model', name: 'Stale alpha name' }] })
    })

    expect(screen.getByLabelText('names')).not.toHaveTextContent('Stale alpha name')
    expect(screen.getByLabelText('names')).toHaveTextContent('beta-model')
  })

  it('keeps a saved endpoint at its list position', async () => {
    mockSaveEndpointConfig.mockResolvedValue({ ...beta, display_name: 'Beta renamed' })
    const user = userEvent.setup()
    renderProbe()
    await waitFor(() => expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta'))

    await user.click(screen.getByRole('button', { name: 'Save beta' }))

    await waitFor(() => expect(mockSaveEndpointConfig).toHaveBeenCalled())
    expect(screen.getByLabelText('order')).toHaveTextContent('alpha,beta')
  })
})

describe('endpoint state per edition', () => {
  const builtinEndpoint = {
    endpoint_id: 'builtin',
    display_name: '内置',
    driver: 'openai_chat' as const,
    base_url: 'https://platform.test/v1',
    models_url: '',
    default_model: '',
    model_ids: ['gpt-4o-mini'],
    is_active: true,
    is_system: true,
    api_key_configured: true,
  }

  function StateProbe(): JSX.Element {
    const {
      endpointId,
      endpoints,
      configStatus,
      activeEndpoint,
      availableModels,
      modelsError,
      isLoading,
      refreshEndpoints,
    } = useEndpointConfig()
    return (
      <>
        <output aria-label="state">
          {`${endpointId}|${endpoints.map((item) => item.endpoint_id).join(',')}|${availableModels
            .map((model) => model.id)
            .join(',')}|${modelsError ?? '-'}|${isLoading ? 'loading' : 'idle'}`}
        </output>
        <output aria-label="config status">{configStatus}</output>
        <output aria-label="active endpoint">{activeEndpoint?.endpoint_id ?? ''}</output>
        <button type="button" onClick={() => void refreshEndpoints()}>
          Refresh
        </button>
      </>
    )
  }

  beforeEach(() => {
    mockIsLocalMode = false
    vi.clearAllMocks()
    mockUseAuth.mockReturnValue({
      user: { username: 'alice', role: 'user', email: null, displayName: 'Alice' },
      isLoading: false,
    })
  })

  it('renders the served built-in endpoint and its real model list in the hosted edition', async () => {
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'builtin', endpoints: [builtinEndpoint] })
    mockGetEndpointModels.mockResolvedValue({ models: [{ id: 'served-model', name: 'Served model' }] })

    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )

    expect(await screen.findByText('builtin|builtin|served-model|-|idle')).toBeInTheDocument()
  })

  it('stays empty without inventing an endpoint when the hosted edition serves nothing yet', async () => {
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: '', endpoints: [] })

    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )

    expect(await screen.findByText('|||-|idle')).toBeInTheDocument()
  })

  it('shows a served empty catalog as a legitimate empty state in the hosted edition', async () => {
    mockGetEndpointConfigs.mockResolvedValue({
      active_endpoint_id: 'builtin',
      endpoints: [{ ...builtinEndpoint, model_ids: [] }],
    })
    mockGetEndpointModels.mockResolvedValue({ models: [] })

    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )

    expect(await screen.findByText('builtin|builtin||-|idle')).toBeInTheDocument()
  })

  it('falls back to the configured model list when local discovery returns nothing', async () => {
    mockIsLocalMode = true
    mockGetEndpointConfigs.mockResolvedValue({
      active_endpoint_id: 'lab',
      endpoints: [{ ...builtinEndpoint, endpoint_id: 'lab', is_system: false, model_ids: ['gpt-6-luna'] }],
    })
    mockGetEndpointModels.mockResolvedValue({ models: [] })

    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )

    expect(await screen.findByText('lab|lab|gpt-6-luna|-|idle')).toBeInTheDocument()
  })

  it.each([
    fetchError,
    ['config: not readable', 'config: not readable'],
  ])('keeps the endpoint configuration failure cause: %s', async (message, expected) => {
    await i18n.changeLanguage('zh')
    mockGetEndpointConfigs.mockRejectedValueOnce(new Error(message))
    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )
    expect(await screen.findByText((text) => text.endsWith(expected + '|idle'))).toBeVisible()
  })

  it.each([true, false])('stays empty after a failed read and recovers on refresh (local: %s)', async (local) => {
    mockIsLocalMode = local
    mockGetEndpointConfigs.mockRejectedValueOnce(new Error('network down'))

    const user = userEvent.setup()
    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )

    expect(
      await screen.findByText('|||Failed to load endpoint configuration. network down|idle'),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('config status')).toHaveTextContent('failed')

    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'builtin', endpoints: [builtinEndpoint] })
    mockGetEndpointModels.mockResolvedValue({ models: [{ id: 'served-model', name: 'Served model' }] })
    await user.click(screen.getByRole('button', { name: 'Refresh' }))

    expect(await screen.findByText('builtin|builtin|served-model|-|idle')).toBeInTheDocument()
    expect(screen.getByLabelText('config status')).toHaveTextContent('ready')
  })

  it('publishes the stored configuration and its server default before the model list answers', async () => {
    mockIsLocalMode = true
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'builtin', endpoints: [builtinEndpoint] })
    mockGetEndpointModels.mockReturnValue(new Promise(() => undefined))

    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )

    // The saved model ids stand in for the catalog, and `isLoading` still covers the catalog request.
    expect(await screen.findByText('builtin|builtin|gpt-4o-mini|-|loading')).toBeInTheDocument()
    expect(screen.getByLabelText('config status')).toHaveTextContent('ready')
    expect(screen.getByLabelText('active endpoint')).toHaveTextContent('builtin')
  })

  it('never lists the previous endpoint\'s models for a new default', async () => {
    mockGetEndpointConfigs.mockResolvedValueOnce({ active_endpoint_id: 'builtin', endpoints: [builtinEndpoint] })
    mockGetEndpointModels.mockResolvedValueOnce({ models: [{ id: 'served-model', name: 'Served model' }] })
    const user = userEvent.setup()
    render(
      <EndpointConfigProvider>
        <StateProbe />
      </EndpointConfigProvider>,
    )
    expect(await screen.findByText('builtin|builtin|served-model|-|idle')).toBeInTheDocument()

    mockGetEndpointConfigs.mockResolvedValue({
      active_endpoint_id: 'other',
      endpoints: [{ ...builtinEndpoint, endpoint_id: 'other', model_ids: ['other-saved'] }],
    })
    mockGetEndpointModels.mockReturnValue(new Promise(() => undefined))
    await user.click(screen.getByRole('button', { name: 'Refresh' }))

    expect(await screen.findByText('other|other|other-saved|-|loading')).toBeInTheDocument()
    expect(screen.getByLabelText('config status')).toHaveTextContent('ready')
  })

})

describe('self-hosted endpoint settings after a failed load', () => {
  beforeEach(() => {
    mockIsLocalMode = true
    vi.clearAllMocks()
    mockUseAuth.mockReturnValue({
      user: { username: 'alice', role: 'user', email: null, displayName: 'Alice' },
      isLoading: false,
    })
    mockGetEndpointModels.mockResolvedValue({ models: [{ id: 'served-model', name: 'Served model' }] })
  })

  it('shows only the failure and a retry, then the stored configuration', async () => {
    mockGetEndpointConfigs.mockRejectedValue(new Error('network down'))
    const user = userEvent.setup()
    render(
      <EndpointConfigProvider>
        <EndpointSettings />
      </EndpointConfigProvider>,
    )

    // The first read has not answered yet, so only the loading line shows.
    expect(screen.getByText('Loading endpoints')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to load endpoint configuration. network down')
    expect(screen.queryByText('Missing key')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New endpoint' })).not.toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Endpoints' })).not.toBeInTheDocument()

    // A retry that fails again keeps the form away.
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()

    mockGetEndpointConfigs.mockResolvedValue({
      active_endpoint_id: 'lab',
      endpoints: [{ ...alphaEndpoint, endpoint_id: 'lab', display_name: 'Stored', base_url: 'https://stored.test/v1' }],
    })
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByDisplayValue('https://stored.test/v1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('endpoint settings while the model list is slow', () => {
  const stored = { ...alphaEndpoint, endpoint_id: 'stored', display_name: 'Stored', base_url: 'https://stored.test/v1' }
  const builtin = { ...stored, endpoint_id: 'builtin', display_name: '内置', is_system: true }

  beforeEach(() => {
    vi.clearAllMocks()
    mockUseAuth.mockReturnValue({
      user: { username: 'alice', role: 'user', email: null, displayName: 'Alice' },
      isLoading: false,
    })
    mockGetEndpointModels.mockReturnValue(new Promise(() => undefined))
  })

  function renderSettings(props: { hostedAdmin?: boolean } = {}) {
    return render(
      <EndpointConfigProvider>
        <EndpointSettings {...props} />
      </EndpointConfigProvider>,
    )
  }

  it.each([
    ['self-hosted', true, stored],
    ['hosted administrator', false, builtin],
  ] as const)('%s: the form is usable and keeps what was typed when the list arrives', async (_edition, local, endpoint) => {
    mockIsLocalMode = local
    let resolveModels!: (value: { models: { id: string; name: string }[] }) => void
    const catalog = new Promise<{ models: { id: string; name: string }[] }>((resolve) => {
      resolveModels = resolve
    })
    mockGetEndpointModels.mockReturnValue(catalog)
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: endpoint.endpoint_id, endpoints: [endpoint] })
    mockSaveEndpointConfig.mockReturnValue(new Promise(() => undefined))
    const user = userEvent.setup()
    renderSettings({ hostedAdmin: !local })

    const baseUrl = await screen.findByDisplayValue('https://stored.test/v1')
    expect(screen.queryByText('Loading endpoints')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.clear(baseUrl)
    await user.type(baseUrl, 'https://stored.test/v2')
    await user.type(screen.getByLabelText('API Key'), 'sk-typed')

    await act(async () => {
      resolveModels({ models: [{ id: 'late-model', name: 'Late model' }] })
    })

    expect(await screen.findByRole('checkbox', { name: 'Late model' })).toBeInTheDocument()
    expect(screen.getByLabelText('Base URL')).toHaveValue('https://stored.test/v2')
    expect(screen.getByLabelText('API Key')).toHaveValue('sk-typed')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(mockSaveEndpointConfig).toHaveBeenCalledWith(
      expect.objectContaining({ base_url: 'https://stored.test/v2', api_key: 'sk-typed' }),
    )
  })

  it('saves while the model list has not answered', async () => {
    mockIsLocalMode = true
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'stored', endpoints: [stored] })
    mockSaveEndpointConfig.mockReturnValue(new Promise(() => undefined))
    const user = userEvent.setup()
    renderSettings()

    await user.type(await screen.findByDisplayValue('https://stored.test/v1'), '/next')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(mockSaveEndpointConfig).toHaveBeenCalledWith(
      expect.objectContaining({ base_url: 'https://stored.test/v1/next' }),
    )
  })

  it('returns to the default after a delete without a loading line or a blank form', async () => {
    mockIsLocalMode = true
    const extra = { ...stored, endpoint_id: 'extra', display_name: 'Extra', base_url: 'https://extra.test/v1', is_active: false }
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'stored', endpoints: [stored, extra] })
    mockDeleteEndpointConfig.mockResolvedValue(undefined)
    mockGetEndpointModels.mockImplementation(async (endpointId: string) => ({
      models: [{ id: `${endpointId}-model`, name: `${endpointId}-model` }],
    }))
    const user = userEvent.setup()
    renderSettings()
    await screen.findByDisplayValue('https://stored.test/v1')
    await user.click(screen.getByRole('button', { name: /^Extra/ }))
    expect(await screen.findByRole('checkbox', { name: 'extra-model' })).toBeInTheDocument()

    let resolveReload!: (value: unknown) => void
    mockGetEndpointConfigs.mockReturnValue(
      new Promise((resolve) => {
        resolveReload = resolve
      }),
    )
    mockGetEndpointModels.mockReturnValue(new Promise(() => undefined))
    await user.click(screen.getByRole('button', { name: 'Delete endpoint' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(mockGetEndpointConfigs).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Loading endpoints')).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('https://extra.test/v1')).toBeInTheDocument()

    await act(async () => {
      resolveReload({ active_endpoint_id: 'stored', endpoints: [stored] })
    })

    expect(screen.getByDisplayValue('https://stored.test/v1')).toBeInTheDocument()
    expect(screen.queryByText('Loading endpoints')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'New endpoint' })).not.toBeInTheDocument()
    // The deleted endpoint's catalog never shows under the default.
    expect(screen.queryByRole('checkbox', { name: 'extra-model' })).not.toBeInTheDocument()
  })

  it('removes a failed test from the list and the test button once the endpoint is saved', async () => {
    mockIsLocalMode = true
    mockGetEndpointConfigs.mockResolvedValue({ active_endpoint_id: 'stored', endpoints: [stored] })
    mockGetEndpointModels.mockResolvedValue({ models: [{ id: 'stored-model', name: 'stored-model' }] })
    mockTestEndpointConnection.mockResolvedValue({ success: false, message: '401 Unauthorized', latency_ms: 40 })
    mockSaveEndpointConfig.mockResolvedValue(stored)
    const user = userEvent.setup()
    renderSettings()
    await screen.findByDisplayValue('https://stored.test/v1')

    await user.click(screen.getByRole('button', { name: 'Test connection' }))
    expect(await screen.findByText('Connection failed')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('401 Unauthorized')

    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Endpoint saved.')).toBeInTheDocument()
    expect(screen.queryByText('Connection failed')).not.toBeInTheDocument()
    expect(screen.queryByText(/401 Unauthorized/)).not.toBeInTheDocument()
  })
})

describe('buildChatModels', () => {
  it('merges selected models of every keyed endpoint, active endpoint first, tagged with their endpoint', async () => {
    const { buildChatModels } = await import('./EndpointConfigContext')
    const active = { ...alphaEndpoint, endpoint_id: 'studio', model_ids: ['claude-opus-5-5', 'shared'] }
    const backup = { ...alphaEndpoint, endpoint_id: 'backup', is_active: false, model_ids: ['qwen3.8:27b', 'shared'] }
    const unkeyed = { ...alphaEndpoint, endpoint_id: 'lab', is_active: false, api_key_configured: false, model_ids: ['gpt-x'] }
    const empty = { ...alphaEndpoint, endpoint_id: 'openrouter', is_active: false, model_ids: [] }
    const hidden = { ...alphaEndpoint, endpoint_id: 'hidden', is_active: false, enabled: false, model_ids: ['hidden-model'] }

    const models = buildChatModels([unkeyed, backup, active, empty, hidden], active, [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }])

    expect(models).toEqual([
      { id: 'claude-opus-5-5', name: 'Opus 5.5', endpoint_id: 'studio' },
      { id: 'shared', name: 'shared', endpoint_id: 'studio' },
      { id: 'qwen3.8:27b', name: 'qwen3.8:27b', endpoint_id: 'backup' },
    ])
  })
})
