import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfilesProvider } from '../../contexts/ProfilesContext'
import { announceModelConfigChange, onModelConfigChange } from '../../lib/modelConfigSync'
import type { AgentProvider, ModelCatalogSource, ModelDefaultEntry, Profile } from '../../services/api'
import { ApiError } from '../../services/api/client'
import { ProfilesSettings } from './ProfilesSettings'

let mockDefaults: Record<string, ModelDefaultEntry> | null = null
let mockDefaultsError: string | null = null
let mockSavingPurpose: string | null = null
const mockRefreshDefaults = vi.fn()
const mockSaveProfileDefault = vi.fn()

const api = vi.hoisted(() => ({
  getAgentProviders: vi.fn(),
  getProfiles: vi.fn(),
  createProfile: vi.fn(),
  updateProfile: vi.fn(),
  deleteProfile: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('../../contexts/AuthContext', () => ({ IS_LOCAL_AUTH_MODE: true }))
let catalogSources: ModelCatalogSource[] = []
let catalogStatus: 'loading' | 'ready' | 'failed' = 'ready'
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => ({ sources: catalogSources, status: catalogStatus, error: null, refresh: vi.fn() }),
  useOptionalModelCatalog: () => ({ sources: catalogSources, status: catalogStatus, error: null, refresh: vi.fn() }),
}))
const endpointConfig = vi.hoisted(() => ({
  endpoints: [
    { endpoint_id: 'main', display_name: 'Main Endpoint', enabled: true, model_ids: [] },
    { endpoint_id: 'disabled', display_name: 'Disabled Endpoint', enabled: false, model_ids: [] },
  ],
}))
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    ...endpointConfig,
    endpointId: 'main',
    activeEndpoint: { endpoint_id: 'main', display_name: 'Main Endpoint' },
    isLoading: false,
  }),
}))
vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => ({
    defaults: mockDefaults,
    loading: false,
    error: mockDefaultsError,
    savingPurpose: mockSavingPurpose,
    refreshDefaults: mockRefreshDefaults,
    saveDefault: vi.fn(),
    saveProfileDefault: mockSaveProfileDefault,
  }),
}))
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
    {
      id: 'gpt-hidden',
      label: 'GPT Hidden',
      endpoint_id: 'main',
      thinking_options: [],
      hidden: true,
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
      id: 'sonnet',
      label: 'Sonnet',
      endpoint_id: '',
      thinking_options: [{ id: 'high', label: 'High' }],
      hidden: false,
      added: false,
    },
  ],
  modes: [{ id: 'plan', label: 'Plan' }],
  thinking_options: [{ id: 'low', label: 'Low' }],
}

const fastProfile: Profile = {
  profile_id: 'p1',
  name: 'Fast',
  provider_id: 'pi',
  endpoint_id: 'main',
  model: 'gpt-5',
  mode: '',
  thinking: '',
  system_prompt: '',
}

const claudeProfile: Profile = {
  profile_id: 'p2',
  name: 'Claude Plan',
  provider_id: 'claude',
  endpoint_id: '',
  model: 'sonnet',
  mode: 'plan',
  thinking: 'high',
  system_prompt: 'Be brief.',
}

function renderProfiles() {
  return render(
    <ProfilesProvider>
      <ProfilesSettings />
    </ProfilesProvider>,
  )
}

function catalogFixture(): ModelCatalogSource[] {
  return [
    {
      source: 'main',
      provider_id: 'pi',
      endpoint_id: 'main',
      label: 'Main Endpoint',
      kind: 'endpoint',
      driver: 'openai_chat',
      is_default: true,
      usable: true,
      code: '',
      reason: '',
      models: [
        { id: 'gpt-5', label: 'GPT 5', thinking_options: [], blocked: {} },
      ],
    },
    {
      source: 'disabled',
      provider_id: 'pi',
      endpoint_id: 'disabled',
      label: 'Disabled Endpoint',
      kind: 'endpoint',
      driver: 'openai_chat',
      is_default: false,
      usable: false,
      code: 'endpoint_disabled',
      reason: "Endpoint 'Disabled Endpoint' is disabled.",
      models: [],
    },
    {
      source: 'agent:claude',
      provider_id: 'claude',
      endpoint_id: '',
      label: 'Claude Code',
      kind: 'agent',
      driver: '',
      is_default: false,
      usable: true,
      code: '',
      reason: '',
      models: [
        {
          id: 'sonnet',
          label: 'Sonnet',
          thinking_options: [{ id: 'high', label: 'High' }],
          blocked: {},
        },
      ],
    },
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDefaults = null
  mockDefaultsError = null
  mockSavingPurpose = null
  mockSaveProfileDefault.mockResolvedValue(true)
  catalogSources = catalogFixture()
  catalogStatus = 'ready'
  endpointConfig.endpoints = [
    { endpoint_id: 'main', display_name: 'Main Endpoint', enabled: true, model_ids: [] },
    { endpoint_id: 'disabled', display_name: 'Disabled Endpoint', enabled: false, model_ids: [] },
  ]
  api.getAgentProviders.mockResolvedValue({ providers: [piProvider, claudeProvider] })
  api.getProfiles.mockResolvedValue({ profiles: [fastProfile, claudeProfile] })
  api.createProfile.mockImplementation(async (input: Record<string, unknown>) => ({
    ...input,
    profile_id: 'p3',
  }))
  api.updateProfile.mockImplementation(async (profileId: string, input: Record<string, unknown>) => ({
    ...input,
    profile_id: profileId,
  }))
  api.deleteProfile.mockResolvedValue(undefined)
})

describe('ProfilesSettings', () => {
  it.each([
    ['removed', 'Source removed'],
    ['disabled', 'Source disabled'],
  ])('explains a %s endpoint and lets the user repair the profile', async (endpoint_id, reason) => {
    const user = userEvent.setup()
    api.getProfiles.mockResolvedValue({ profiles: [{ ...fastProfile, endpoint_id }] })
    renderProfiles()
    expect(await screen.findByRole('status')).toHaveTextContent(`${reason} · Choose another model.`)
    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))
    expect(screen.getByLabelText('Endpoint')).toHaveValue(endpoint_id)
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled()
    await user.selectOptions(screen.getByLabelText('Endpoint'), 'main')
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()
  })

  it('follows catalog Endpoint changes in the dropdown and explains a removed saved Endpoint', async () => {
    const user = userEvent.setup()
    const view = renderProfiles()
    await screen.findByRole('heading', { name: 'Fast' })

    catalogSources = [
      {
        source: 'extra',
        provider_id: 'pi',
        endpoint_id: 'extra',
        label: 'Extra Endpoint',
        kind: 'endpoint',
        driver: 'openai_chat',
        is_default: false,
        usable: true,
        code: '',
        reason: '',
        models: [{ id: 'new-model', label: 'New Model', thinking_options: [], blocked: {} }],
      },
      ...catalogFixture().filter((source) => source.source !== 'main'),
    ]
    view.rerender(
      <ProfilesProvider>
        <ProfilesSettings />
      </ProfilesProvider>,
    )

    const fastRow = (await screen.findByRole('heading', { name: 'Fast' })).closest('li') as HTMLElement
    expect(within(fastRow).getByRole('status')).toHaveTextContent('Source removed · Choose another model.')

    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))
    const endpointSelect = screen.getByLabelText('Endpoint')
    expect(endpointSelect).toHaveValue('main')
    expect(within(endpointSelect).getByRole('option', { name: 'main · Source removed' })).toBeDisabled()
    expect(within(endpointSelect).queryByRole('option', { name: 'Main Endpoint' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'New profile' }))
    const newEndpointSelect = screen.getByLabelText('Endpoint')
    expect(within(newEndpointSelect).getByRole('option', { name: 'Extra Endpoint' })).toBeInTheDocument()
    expect(within(newEndpointSelect).queryByRole('option', { name: 'Main Endpoint' })).not.toBeInTheDocument()
  })

  it('labels a saved Endpoint that another tab disabled', async () => {
    const user = userEvent.setup()
    const view = renderProfiles()
    await screen.findByRole('heading', { name: 'Fast' })

    catalogSources = catalogFixture().map((source) =>
      source.source === 'main'
        ? {
            ...source,
            usable: false,
            code: 'endpoint_disabled',
            reason: "Endpoint 'Main Endpoint' is disabled.",
          }
        : source,
    )
    view.rerender(
      <ProfilesProvider>
        <ProfilesSettings />
      </ProfilesProvider>,
    )

    expect(await screen.findByRole('status')).toHaveTextContent('Source disabled · Choose another model.')
    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))
    const endpointSelect = screen.getByLabelText('Endpoint')
    expect(within(endpointSelect).getByRole('option', { name: 'Main Endpoint · Source disabled' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled()
  })

  it.each<[string, Partial<ModelCatalogSource>, string]>([
    [
      'disabled',
      { usable: false, code: 'provider_disabled', reason: "Agent Provider 'Claude Code' is disabled." },
      'Source disabled · Choose another model.',
    ],
    [
      'offline',
      { usable: false, code: 'provider_unavailable', reason: 'The Skiplec daemon is offline' },
      'The Skiplec daemon is offline · Choose another model.',
    ],
    ['missing its model', { models: [] }, 'Model unavailable · Choose another model.'],
  ])('explains an external Agent Provider when it is %s', async (_case, patch, expected) => {
    const user = userEvent.setup()
    catalogSources = catalogFixture().map((source) =>
      source.source === 'agent:claude' ? { ...source, ...patch } : source,
    )
    renderProfiles()

    const row = (await screen.findByRole('heading', { name: 'Claude Plan' })).closest('li') as HTMLElement
    expect(await within(row).findByRole('status')).toHaveTextContent(expected)

    await user.click(screen.getByRole('button', { name: 'Edit profile Claude Plan' }))
    expect(screen.getByLabelText('Model')).toHaveValue('sonnet')
    expect(screen.getByRole('alert')).toHaveTextContent(expected)
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled()
  })

  it('keeps a saved model missing from its source as a disabled option with a reason', async () => {
    const user = userEvent.setup()
    catalogSources = catalogFixture().map((source) =>
      source.source === 'main' ? { ...source, models: [] } : source,
    )
    renderProfiles()

    const row = (await screen.findByRole('heading', { name: 'Fast' })).closest('li') as HTMLElement
    expect(await within(row).findByRole('status')).toHaveTextContent('Model unavailable · Choose another model.')
    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))
    const modelSelect = screen.getByLabelText('Model')
    expect(modelSelect).toHaveValue('gpt-5')
    expect(within(modelSelect).getByRole('option', { name: 'gpt-5 · Model unavailable' })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('Model unavailable · Choose another model.')
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled()
  })

  it('reloads the list on a model config change while keeping the open form draft', async () => {
    const user = userEvent.setup()
    renderProfiles()
    await screen.findByRole('heading', { name: 'Fast' })

    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))
    await user.clear(screen.getByLabelText('Name'))
    await user.type(screen.getByLabelText('Name'), 'Draft')

    let resolveRefresh: (value: { profiles: Profile[] }) => void = () => {}
    api.getProfiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve
        }),
    )
    act(() => announceModelConfigChange())
    expect(api.getProfiles).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText('Name')).toHaveValue('Draft')
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New profile' })).toBeEnabled()

    await act(async () => {
      resolveRefresh({ profiles: [{ ...fastProfile, name: 'Renamed' }, claudeProfile] })
    })
    expect(await screen.findByRole('heading', { name: 'Renamed' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('Draft')
  })


  it.each([
    [
      "Agent Provider 'codex' is unavailable: The Skiplec daemon is not running at http://localhost:17890 (ConnectError: refused). Start it on the host with 'npm run -s skiplec -- daemon start'.",
      'Agent Provider“codex”不可用：Skiplec daemon 未在 http://localhost:17890 运行（ConnectError: refused）。请在宿主机运行 npm run -s skiplec -- daemon start 启动它。',
    ],
    ['Model unavailable', '模型不可用。请选择其他模型。'],
    ['upstream: pool closed', 'upstream: pool closed'],
  ])('localizes profile save errors and preserves unknown details (%s)', async (message, expected) => {
    await i18n.changeLanguage('zh')
    const user = userEvent.setup()
    api.updateProfile.mockRejectedValueOnce(new Error(message))
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: '编辑 Profile Fast' }))
    await user.click(screen.getByRole('button', { name: '保存 Profile' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('renders labeled fields, hides hidden models, and clears dependent fields on provider change', async () => {
    const user = userEvent.setup()
    renderProfiles()

    await screen.findByRole('heading', { name: 'Fast' })
    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))

    expect(screen.getByLabelText('Name')).toHaveValue('Fast')
    expect(screen.getByLabelText('Provider')).toHaveValue('pi')
    expect(screen.getByLabelText('Endpoint')).toHaveValue('main')
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-5')
    expect(screen.getByLabelText('System prompt')).toHaveValue('')
    expect(
      screen.getByText(
        'Mode and System prompt apply in Chat and Vibe Study. Thinking sets the default thinking effort.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByLabelText('Mode')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Thinking')).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'GPT Hidden' })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Main Endpoint' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Disabled Endpoint' })).not.toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Provider'), 'claude')

    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Model')).toHaveValue('')
    expect(screen.getByLabelText('Mode')).toHaveValue('')
    expect(screen.queryByLabelText('Thinking')).not.toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Model'), 'sonnet')
    expect(screen.getByLabelText('Thinking')).toHaveValue('')
  })

  it('loads mode and thinking options for an external profile', async () => {
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Edit profile Claude Plan' }))

    expect(screen.getByLabelText('Mode')).toHaveValue('plan')
    expect(screen.getByLabelText('Thinking')).toHaveValue('high')
    expect(screen.getByLabelText('System prompt')).toHaveValue('Be brief.')
    expect(within(screen.getByLabelText('Mode')).getByRole('option', { name: 'Plan' })).toBeInTheDocument()
    expect(within(screen.getByLabelText('Thinking')).getByRole('option', { name: 'High' })).toBeInTheDocument()
  })

  it('creates a pi profile and keeps the form open on a 422 save error', async () => {
    const user = userEvent.setup()
    api.createProfile.mockRejectedValueOnce(new Error('Profile name is already taken'))
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'New profile' }))
    expect(screen.getByLabelText('Provider')).toHaveValue('pi')
    await user.type(screen.getByLabelText('Name'), 'Deep Work')
    await user.selectOptions(screen.getByLabelText('Endpoint'), 'main')
    await user.selectOptions(screen.getByLabelText('Model'), 'gpt-5')
    await user.click(screen.getByRole('button', { name: 'Save profile' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Profile name is already taken')
    expect(screen.getByLabelText('Name')).toHaveValue('Deep Work')
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-5')
    api.createProfile.mockResolvedValueOnce({
      profile_id: 'p3',
      name: 'Deep Work',
      provider_id: 'pi',
      endpoint_id: 'main',
      model: 'gpt-5',
      mode: '',
      thinking: '',
      system_prompt: '',
    })
    await user.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() =>
      expect(api.createProfile).toHaveBeenLastCalledWith({
        name: 'Deep Work',
        provider_id: 'pi',
        endpoint_id: 'main',
        model: 'gpt-5',
        mode: '',
        thinking: '',
        system_prompt: '',
      }),
    )
    expect(await screen.findByRole('heading', { name: 'Deep Work' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Profile saved.')
  })

  it('updates a profile and announces the change to other readers', async () => {
    const listener = vi.fn()
    const unsubscribe = onModelConfigChange(listener)
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Edit profile Fast' }))
    await user.clear(screen.getByLabelText('Name'))
    await user.type(screen.getByLabelText('Name'), 'Faster')
    await user.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() =>
      expect(api.updateProfile).toHaveBeenCalledWith('p1', {
        name: 'Faster',
        provider_id: 'pi',
        endpoint_id: 'main',
        model: 'gpt-5',
        mode: '',
        thinking: '',
        system_prompt: '',
      }),
    )
    expect(await screen.findByRole('heading', { name: 'Faster' })).toBeInTheDocument()
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('lists the purposes using a profile before deleting it and announces the change', async () => {
    mockDefaults = {
      chat: {
        profile_id: 'p1',
        profile_name: 'Fast',
        endpoint_id: 'main',
        model: 'gpt-5',
        source: 'saved',
        invalidated: null,
      },
      note_generation: {
        profile_id: null,
        profile_name: null,
        endpoint_id: 'main',
        model: 'gpt-5',
        source: 'fallback',
        invalidated: null,
      },
      translation: {
        profile_id: null,
        profile_name: null,
        endpoint_id: 'main',
        model: 'gpt-5',
        source: 'fallback',
        invalidated: {
          profile_id: 'p1',
          profile_name: 'Fast',
          endpoint_id: 'main',
          model: 'gpt-5',
          reason: 'endpoint_disabled',
        },
      },
    }
    const listener = vi.fn()
    const unsubscribe = onModelConfigChange(listener)
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Delete profile Fast' }))
    expect(screen.getByRole('heading', { name: 'Delete profile' })).toBeInTheDocument()
    expect(
      screen.getByText(
        'This profile is used by Chat, Translation. Deleting it returns those purposes to automatic selection.',
      ),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.deleteProfile).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Delete profile Fast' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteProfile).toHaveBeenCalledWith('p1'))
    expect(await screen.findByRole('status')).toHaveTextContent('Profile deleted.')
    expect(screen.queryByRole('heading', { name: 'Fast' })).not.toBeInTheDocument()
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('keeps a saved edit when an older refresh finishes afterwards', async () => {
    const user = userEvent.setup()
    const view = renderProfiles()
    await screen.findByRole('heading', { name: 'Fast' })

    let resolveRefresh: (value: { profiles: Profile[] }) => void = () => {}
    api.getProfiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve
        }),
    )
    endpointConfig.endpoints = [
      ...endpointConfig.endpoints,
      { endpoint_id: 'extra', display_name: 'Extra Endpoint', enabled: true, model_ids: [] },
    ]
    view.rerender(
      <ProfilesProvider>
        <ProfilesSettings />
      </ProfilesProvider>,
    )
    await waitFor(() => expect(api.getProfiles).toHaveBeenCalledTimes(2))

    await user.click(screen.getByRole('button', { name: 'Edit profile Fast' }))
    await user.clear(screen.getByLabelText('Name'))
    await user.type(screen.getByLabelText('Name'), 'Faster')
    api.getProfiles.mockResolvedValue({ profiles: [{ ...fastProfile, name: 'Faster' }, claudeProfile] })
    await user.click(screen.getByRole('button', { name: 'Save profile' }))
    expect(await screen.findByRole('heading', { name: 'Faster' })).toBeInTheDocument()

    await act(async () => {
      resolveRefresh({ profiles: [fastProfile, claudeProfile] })
    })
    expect(await screen.findByRole('heading', { name: 'Faster' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Fast' })).not.toBeInTheDocument()
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument()
    expect(api.getProfiles).toHaveBeenCalledTimes(3)
  })

  it('closes the edit form and drops a profile deleted elsewhere on save', async () => {
    const user = userEvent.setup()
    api.updateProfile.mockRejectedValueOnce(new ApiError('Profile not found: p1', 404, 'Not Found'))
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Edit profile Fast' }))
    await user.click(screen.getByRole('button', { name: 'Save profile' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Profile not found: p1')
    expect(screen.queryByRole('heading', { name: 'Fast' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
  })

  it('drops a profile deleted elsewhere when delete returns 404', async () => {
    const user = userEvent.setup()
    api.deleteProfile.mockRejectedValueOnce(new ApiError('Profile not found: p1', 404, 'Not Found'))
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Delete profile Fast' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Profile not found: p1')
    expect(screen.queryByRole('heading', { name: 'Fast' })).not.toBeInTheDocument()
  })

  it('asks for confirmation about unknown purposes before defaults load', async () => {
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Delete profile Fast' }))

    expect(
      screen.getByText('Deleting this profile returns any purpose that uses it to automatic selection.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/No purpose uses this profile/)).not.toBeInTheDocument()
  })

  it('closes the edit form when deleting the profile being edited', async () => {
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Edit profile Fast' }))
    await user.click(screen.getByRole('button', { name: 'Delete profile Fast' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteProfile).toHaveBeenCalledWith('p1'))
    expect(await screen.findByRole('status')).toHaveTextContent('Profile deleted.')
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Fast' })).not.toBeInTheDocument()
  })

  it('disables stopped or unavailable providers and labels their status while keeping the current value', async () => {
    const stoppedClaude = { ...claudeProvider, enabled: false }
    const unavailableCodex = {
      ...claudeProvider,
      provider_id: 'codex',
      label: 'Codex',
      extends: 'codex',
      available: false,
      unavailable_code: 'provider_unavailable',
    }
    api.getAgentProviders.mockResolvedValue({ providers: [piProvider, stoppedClaude, unavailableCodex] })
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Edit profile Claude Plan' }))
    const select = screen.getByLabelText('Provider')
    expect(select).toHaveValue('claude')

    const stoppedOption = within(select).getByRole('option', {
      name: 'Claude Code (Disabled)',
    }) as HTMLOptionElement
    const unavailableOption = within(select).getByRole('option', {
      name: 'Codex (Unavailable)',
    }) as HTMLOptionElement
    const piOption = within(select).getByRole('option', { name: 'pi' }) as HTMLOptionElement

    expect(stoppedOption.disabled).toBe(true)
    expect(unavailableOption.disabled).toBe(true)
    expect(piOption.disabled).toBe(false)
  })

  it('lets a pi profile choose a thinking option from the model catalog', async () => {
    catalogSources = catalogFixture().map((source) =>
      source.source === 'main'
        ? {
            ...source,
            models: [
              {
                id: 'gpt-5',
                label: 'GPT 5',
                thinking_options: [
                  { id: 'medium', label: 'Medium' },
                  { id: 'high', label: 'High' },
                ],
                blocked: {},
              },
            ],
          }
        : source,
    )
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'Edit profile Fast' }))
    expect(screen.getByLabelText('Thinking')).toHaveValue('')
    await user.selectOptions(screen.getByLabelText('Thinking'), 'medium')
    await user.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() =>
      expect(api.updateProfile).toHaveBeenCalledWith('p1', {
        name: 'Fast',
        provider_id: 'pi',
        endpoint_id: 'main',
        model: 'gpt-5',
        mode: '',
        thinking: 'medium',
        system_prompt: '',
      }),
    )
  })

  it('lists the models of the chosen Endpoint only', async () => {
    const user = userEvent.setup()
    renderProfiles()

    await user.click(await screen.findByRole('button', { name: 'New profile' }))
    expect(within(screen.getByLabelText('Model')).queryByRole('option', { name: 'GPT 5' })).not.toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Endpoint'), 'main')
    expect(within(screen.getByLabelText('Model')).getByRole('option', { name: 'GPT 5' })).toBeInTheDocument()
  })

  it('sets a profile as the default model for a chosen purpose', async () => {
    const user = userEvent.setup()
    renderProfiles()

    const row = (await screen.findByRole('heading', { name: 'Fast' })).closest('li')
    expect(row).not.toBeNull()
    await user.click(within(row as HTMLElement).getByRole('button', { name: 'Set as default' }))
    await user.click(await screen.findByRole('menuitemradio', { name: 'Chat' }))

    await waitFor(() => expect(mockSaveProfileDefault).toHaveBeenCalledWith('chat', 'p1'))
  })

  it('shows the default save error in the profiles section', async () => {
    mockSaveProfileDefault.mockImplementationOnce(async () => {
      mockDefaultsError = 'Model is not allowed for this purpose'
      return false
    })
    const user = userEvent.setup()
    renderProfiles()

    const row = (await screen.findByRole('heading', { name: 'Fast' })).closest('li')
    await user.click(within(row as HTMLElement).getByRole('button', { name: 'Set as default' }))
    await user.click(await screen.findByRole('menuitemradio', { name: 'Chat' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Model is not allowed for this purpose')
  })

  it('marks the purposes that already use the profile as default', async () => {
    mockDefaults = {
      chat: {
        profile_id: 'p1',
        profile_name: 'Fast',
        endpoint_id: 'main',
        model: 'gpt-5',
        thinking: '',
        source: 'saved',
        invalidated: null,
      },
    }
    const user = userEvent.setup()
    renderProfiles()

    const row = (await screen.findByRole('heading', { name: 'Fast' })).closest('li')
    await user.click(within(row as HTMLElement).getByRole('button', { name: 'Set as default' }))

    expect(await screen.findByRole('menuitemradio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Translation' })).toHaveAttribute('aria-checked', 'false')
  })

  it('disables and explains a purpose the profile cannot serve', async () => {
    catalogSources = catalogFixture().map((source) =>
      source.source === 'agent:claude'
        ? {
            ...source,
            models: source.models.map((model) => ({
              ...model,
              blocked: {
                chat: {
                  code: 'sessions_unsupported',
                  reason:
                    'Claude Code needs a newer Skiplec daemon to hold a conversation. Update Skiplec on the computer that runs the daemon and restart the daemon, or choose another model.',
                },
              },
            })),
          }
        : source,
    )
    const user = userEvent.setup()
    renderProfiles()

    const row = (await screen.findByRole('heading', { name: 'Claude Plan' })).closest('li')
    await user.click(within(row as HTMLElement).getByRole('button', { name: 'Set as default' }))

    const chat = await screen.findByRole('menuitemradio', { name: 'Chat' })
    expect(chat).toBeDisabled()
    expect(chat).toHaveTextContent('Claude Code needs a newer Skiplec daemon to hold a conversation')
  })

  it('reports a load failure and retries', async () => {
    const user = userEvent.setup()
    api.getProfiles.mockRejectedValueOnce(new Error('network down'))
    renderProfiles()

    const region = screen.getByRole('region', { name: 'Profiles' })
    expect(await within(region).findByRole('alert')).toHaveTextContent('Could not load profiles. network down')

    api.getProfiles.mockResolvedValueOnce({ profiles: [fastProfile] })
    await user.click(within(region).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Fast' })).toBeInTheDocument()
  })
})
