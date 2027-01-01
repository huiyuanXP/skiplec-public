import { authErrorCases, createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfilesProvider } from '../../contexts/ProfilesContext'
import { onModelConfigChange } from '../../lib/modelConfigSync'
import { explainBlock } from '../../lib/modelCatalog'
import type { ProviderErrorTranslate } from '../../lib/providerErrors'
import type { AgentProvider } from '../../services/api'
import { AgentProvidersSettings } from './AgentProvidersSettings'

const api = vi.hoisted(() => ({
  getAgentProviders: vi.fn(),
  getProfiles: vi.fn(),
  updateAgentProvider: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
const endpointConfig = vi.hoisted(() => ({ endpoints: [] as Record<string, unknown>[] }))
vi.mock('../../contexts/EndpointConfigContext', () => ({ useEndpointConfig: () => endpointConfig }))
const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

const piProvider: AgentProvider = {
  provider_id: 'pi',
  label: 'pi',
  description: 'Built-in pi agent',
  extends: 'pi',
  enabled: true,
  available: true,
  unavailable_code: '',
  unavailable_reason: '',
  models: [
    {
      id: 'gpt-5',
      label: 'GPT 5',
      endpoint_id: 'main',
      thinking_options: [],
      hidden: false,
      added: false,
    },
  ],
  modes: [],
  thinking_options: [],
}

const claudeProvider: AgentProvider = {
  provider_id: 'claude',
  label: 'Claude Code',
  description: 'Claude agent on this host',
  extends: 'claude',
  enabled: true,
  available: true,
  unavailable_code: '',
  unavailable_reason: '',
  models: [
    {
      id: 'claude-sonnet',
      label: 'Claude Sonnet',
      endpoint_id: '',
      thinking_options: [],
      hidden: false,
      added: false,
    },
    {
      id: 'claude-opus',
      label: 'Claude Opus',
      endpoint_id: '',
      thinking_options: [],
      hidden: true,
      added: false,
    },
  ],
  modes: [{ id: 'plan', label: 'Plan' }],
  thinking_options: [{ id: 'high', label: 'High' }],
}

function renderProviders() {
  return render(
    <ProfilesProvider>
      <AgentProvidersSettings />
    </ProfilesProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  endpointConfig.endpoints = []
  api.getAgentProviders.mockResolvedValue({ providers: [piProvider, claudeProvider] })
  api.getProfiles.mockResolvedValue({ profiles: [] })
  api.updateAgentProvider.mockImplementation(async (providerId: string, update: Record<string, unknown>) => {
    if (providerId === 'claude') return { ...claudeProvider, ...update }
    return piProvider
  })
})

describe('AgentProvidersSettings', () => {
  it.each(authErrorCases)('localizes provider update errors and preserves unknown details (%s)', async (message, expected) => {
    await i18n.changeLanguage('zh')
    const user = userEvent.setup()
    api.updateAgentProvider.mockRejectedValueOnce(new Error(message))
    renderProviders()

    await user.click(await screen.findByRole('switch', { name: '启用 Claude Code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows pi without model controls and external providers with switches and models', async () => {
    renderProviders()

    expect(await screen.findByRole('heading', { name: 'Claude Code' })).toBeInTheDocument()
    expect(screen.getByText('Uses the models listed above.')).toBeInTheDocument()
    expect(screen.getByText('Built-in Skiplec agent')).toBeInTheDocument()
    expect(screen.getByText('Claude Code on the host Skiplec daemon')).toBeInTheDocument()
    // Availability is the normal state, so only an unavailable Provider carries a tag.
    expect(screen.queryByText('Available')).not.toBeInTheDocument()
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Enable Claude Code' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Claude Sonnet' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Claude Opus' })).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Enable pi' })).not.toBeInTheDocument()
  })

  it('updates the enabled state and hides a model through the API', async () => {
    const user = userEvent.setup()
    renderProviders()

    const toggle = await screen.findByRole('switch', { name: 'Enable Claude Code' })
    await user.click(toggle)
    await waitFor(() => expect(api.updateAgentProvider).toHaveBeenCalledWith('claude', { enabled: false }))

    const sonnet = screen.getByRole('checkbox', { name: 'Claude Sonnet' })
    await user.click(sonnet)
    await waitFor(() =>
      expect(api.updateAgentProvider).toHaveBeenCalledWith('claude', {
        hidden_models: ['claude-opus', 'claude-sonnet'],
      }),
    )
  })

  it('announces a model config change after disabling a Provider', async () => {
    const listener = vi.fn()
    const unsubscribe = onModelConfigChange(listener)
    const user = userEvent.setup()
    renderProviders()

    await user.click(await screen.findByRole('switch', { name: 'Enable Claude Code' }))

    await waitFor(() => expect(api.updateAgentProvider).toHaveBeenCalledWith('claude', { enabled: false }))
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('toggles a model when its visible label is clicked', async () => {
    const user = userEvent.setup()
    renderProviders()

    await user.click(await screen.findByText('Claude Opus'))

    await waitFor(() =>
      expect(api.updateAgentProvider).toHaveBeenCalledWith('claude', { hidden_models: [] }),
    )
  })

  it('appends a manually entered model id and rejects invalid ids', async () => {
    const user = userEvent.setup()
    renderProviders()

    const input = await screen.findByLabelText('Add model id · Claude Code')
    await user.type(input, 'claude-sonnet')
    await user.click(screen.getByRole('button', { name: 'Add model' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That model is already in the list.')
    expect(api.updateAgentProvider).not.toHaveBeenCalled()

    await user.clear(input)
    await user.type(input, 'claude-custom{Enter}')
    await waitFor(() =>
      expect(api.updateAgentProvider).toHaveBeenCalledWith('claude', {
        additional_models: ['claude-custom'],
      }),
    )
    expect(input).toHaveValue('')
  })

  it.each([
    [
      'en',
      'The Skiplec container cannot resolve host.docker.internal. Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.',
    ],
    [
      'zh',
      'Skiplec 容器解析不到 host.docker.internal。请在 deploy/.env 里把 SKIPLEC_HOST_GATEWAY 设为宿主机地址，再重新执行启动命令。',
    ],
  ] as const)(
    'shows the backend unavailable reason in %s and matches explainBlock for the same source',
    async (language, expected) => {
      await i18n.changeLanguage(language)
      const reason =
        'The Skiplec container cannot resolve host.docker.internal. Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.'
      api.getAgentProviders.mockResolvedValueOnce({
        providers: [
          piProvider,
          {
            ...claudeProvider,
            available: false,
            unavailable_code: 'provider_unavailable',
            unavailable_reason: reason,
            models: [],
          },
        ],
      })
      renderProviders()

      const t: ProviderErrorTranslate = (key, options) => i18n.t(key, options)
      const explanation = explainBlock({ code: 'provider_unavailable', reason }, t)
      expect(explanation).toBe(expected)
      expect(await screen.findByText(explanation)).toBeInTheDocument()
      expect(screen.queryByText(/daemon is not running|daemon 未运行/i)).not.toBeInTheDocument()
      expect(screen.getByText(language === 'zh' ? '不可用' : 'Unavailable')).toBeInTheDocument()
      expect(
        screen.getByText(language === 'zh' ? '目录中还没有模型。' : 'No models in the catalog yet.'),
      ).toBeInTheDocument()
    },
  )

  it('shows the raw unavailable reason for an unknown code', async () => {
    api.getAgentProviders.mockResolvedValueOnce({
      providers: [
        piProvider,
        {
          ...claudeProvider,
          available: false,
          unavailable_code: 'daemon_error',
          unavailable_reason: 'Daemon exploded while reading the catalog',
          models: [],
        },
      ],
    })
    renderProviders()

    expect(await screen.findByText('Daemon exploded while reading the catalog')).toBeInTheDocument()
  })

  it('shows a custom ACP description and a translated generic description when it is empty', async () => {
    api.getAgentProviders.mockResolvedValueOnce({
      providers: [
        piProvider,
        {
          ...claudeProvider,
          provider_id: 'acp/demo',
          label: 'Demo ACP',
          extends: 'acp',
          description: 'Team agent',
        },
        {
          ...claudeProvider,
          provider_id: 'acp/plain',
          label: 'Plain ACP',
          extends: 'acp',
          description: '',
        },
      ],
    })
    renderProviders()

    expect(await screen.findByText('Team agent')).toBeInTheDocument()
    expect(screen.getByText('ACP agent on the host Skiplec daemon')).toBeInTheDocument()
  })

  it('removes an added model and keeps catalog models without a remove button', async () => {
    const added = { ...claudeProvider.models[0], id: 'claude-typo', label: 'claude-typo', added: true }
    api.getAgentProviders.mockResolvedValue({
      providers: [piProvider, { ...claudeProvider, models: [...claudeProvider.models, added] }],
    })
    const user = userEvent.setup()
    renderProviders()

    await user.click(await screen.findByRole('button', { name: 'Remove model claude-typo' }))

    await waitFor(() =>
      expect(api.updateAgentProvider).toHaveBeenCalledWith('claude', { additional_models: [] }),
    )
    expect(screen.queryByRole('button', { name: 'Remove model claude-sonnet' })).not.toBeInTheDocument()
  })

  it('locks model visibility while the provider is unavailable', async () => {
    const added = { ...claudeProvider.models[0], id: 'mine', label: 'mine', added: true }
    api.getAgentProviders.mockResolvedValue({
      providers: [
        piProvider,
        {
          ...claudeProvider,
          available: false,
          unavailable_code: 'provider_unavailable',
          unavailable_reason: 'offline',
          models: [added],
        },
      ],
    })
    renderProviders()

    expect(await screen.findByRole('checkbox', { name: 'mine' })).toBeDisabled()
  })

  it('reloads the catalog when the endpoints change', async () => {
    const view = renderProviders()
    await screen.findByRole('heading', { name: 'Claude Code' })
    expect(api.getAgentProviders).toHaveBeenCalledTimes(1)

    endpointConfig.endpoints = [{ endpoint_id: 'main', model_ids: ['new-model'] }]
    view.rerender(
      <ProfilesProvider>
        <AgentProvidersSettings />
      </ProfilesProvider>,
    )

    await waitFor(() => expect(api.getAgentProviders).toHaveBeenCalledTimes(2))
  })

  it('keeps a provider update when an older refresh finishes afterwards', async () => {
    const user = userEvent.setup()
    const view = renderProviders()
    await screen.findByRole('heading', { name: 'Claude Code' })

    let resolveRefresh: (value: { providers: AgentProvider[] }) => void = () => {}
    api.getAgentProviders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve
        }),
    )
    endpointConfig.endpoints = [{ endpoint_id: 'main', model_ids: ['new-model'] }]
    view.rerender(
      <ProfilesProvider>
        <AgentProvidersSettings />
      </ProfilesProvider>,
    )
    await waitFor(() => expect(api.getAgentProviders).toHaveBeenCalledTimes(2))

    const newModel = { ...claudeProvider.models[0], id: 'added-upstream', label: 'added-upstream' }
    api.getAgentProviders.mockResolvedValue({
      providers: [piProvider, { ...claudeProvider, enabled: false, models: [...claudeProvider.models, newModel] }],
    })
    await user.click(screen.getByRole('switch', { name: 'Enable Claude Code' }))
    expect(await screen.findByRole('checkbox', { name: 'added-upstream' })).toBeInTheDocument()
    expect(api.getAgentProviders).toHaveBeenCalledTimes(3)
    expect(screen.getByRole('switch', { name: 'Enable Claude Code' })).not.toBeChecked()

    await act(async () => {
      resolveRefresh({ providers: [piProvider, claudeProvider] })
    })
    expect(await screen.findByRole('switch', { name: 'Enable Claude Code' })).not.toBeChecked()
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument()
  })

  it('scrolls a model list in place only when it holds more than 12 models', async () => {
    const models = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ ...claudeProvider.models[0], id: `m${index}`, label: `m${index}` }))
    api.getAgentProviders.mockResolvedValue({
      providers: [
        { ...claudeProvider, provider_id: 'acp/short', label: 'Short', models: models(12) },
        { ...claudeProvider, provider_id: 'acp/long', label: 'Long', models: models(13) },
      ],
    })
    renderProviders()

    await screen.findByRole('heading', { name: 'Long' })
    const [short, long] = screen.getAllByRole('list')
    expect(short).not.toHaveClass('overflow-y-auto')
    expect(long).toHaveClass('max-h-64', 'overflow-y-auto')
  })

  it('reports a load failure and retries', async () => {
    const user = userEvent.setup()
    api.getAgentProviders.mockRejectedValueOnce(new Error('network down'))
    renderProviders()

    const region = screen.getByRole('region', { name: 'Agent Providers' })
    expect(await within(region).findByRole('alert')).toHaveTextContent('Could not load Agent Providers. network down')

    api.getAgentProviders.mockResolvedValueOnce({ providers: [piProvider] })
    await user.click(within(region).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Uses the models listed above.')).toBeInTheDocument()
  })
})
